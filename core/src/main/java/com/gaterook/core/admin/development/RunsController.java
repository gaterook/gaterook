package com.gaterook.core.admin.development;

import com.gaterook.core.development.RunService;
import com.gaterook.core.development.TaskSkills;
import com.gaterook.core.platform.ProblemException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/**
 * Runs of Development › Tasks: preview and start a run of an issue, read its items, and the person's part in it
 * (messages with attachments and those that wait for the agent, answers, permission decisions, mode, interrupt, stop,
 * resume, discard), the review of its changes and the hand-off. Requests name a preview, a run, an item, a waiting
 * message, an option and a move by id, and carry texts, a mode, a model, an effort, branch choices, endpoint slugs,
 * file-choice tokens and the reviewed commit and tree. Folders, remotes and programs are the core's. Two routes serve
 * the desktop app's main process only: a run's worktree to open and its compare page.
 */
@RestController
@RegisterReflectionForBinding({RunService.Preview.class, RunService.PreviewImage.class,
    RunService.EndpointChoice.class, RunService.RunView.class, RunService.PipelineView.class,
    RunService.ProjectRules.class,
    RunService.StageView.class, RunService.QueuedView.class,
    RunService.QueuedAttachment.class, TaskSkills.Skill.class, RunService.SkillRecommendations.class,
    RunService.Sent.class, RunService.ItemView.class, RunService.ItemsPage.class, RunService.ChangedFile.class,
    RunService.DiffView.class, RunService.FileDiffView.class, RunService.DocumentView.class,
    RunService.HandOffPlan.class, RunService.HandOffView.class,
    RunService.RepositoryPlan.class, RunService.RepositoryHandOff.class,
    RunService.HandedOff.class, RunService.ApprovalRow.class, RunService.Summary.class, RunService.ActiveTask.class,
    RunService.SwitchContext.class,
    RunsController.WorktreePath.class, RunsController.ComparePage.class})
class RunsController {

  /** A run's worktree, for the desktop app's Open in. */
  record WorktreePath(String path) {}

  /** The compare page a hand-off left, for the desktop app to open in the browser. */
  record ComparePage(String url) {}

  private final RunService runs;

  RunsController(RunService runs) {
    this.runs = runs;
  }

  /** An omitted folder selection uses the project defaults. Earlier clients may name one {@code folderId}. */
  @PostMapping("/api/development/runs/preview")
  RunService.Preview preview(@RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("connection", "key", "agent", "accountId", "folderId", "folderIds",
        "baseBranches", "workProfile"));
    String legacyId = optional(b, "folderId");
    List<String> ids = b.has("folderIds") ? texts(b, "folderIds") : null;
    if (legacyId != null) {
      if (ids != null) {
        throw ProblemException.unprocessable("Project folders", "Send only one folder selection.", "/folderIds");
      }
      ids = List.of(legacyId);
    }
    return runs.preview(StrictBody.text(b, "connection"), StrictBody.text(b, "key"), optional(b, "agent"),
        optional(b, "accountId"), ids, branchChoices(b, "baseBranches"), optional(b, "workProfile"));
  }

  private static Map<String, String> branchChoices(JsonNode body, String field) {
    JsonNode choices = body.get(field);
    if (choices == null) return Map.of();
    if (!choices.isObject()) {
      throw ProblemException.unprocessable("Branch selection", "Send branch names by repository ID.", "/" + field);
    }
    Map<String, String> branches = new HashMap<>();
    for (String id : choices.propertyNames()) {
      JsonNode branch = choices.get(id);
      if (!branch.isString()) {
        throw ProblemException.unprocessable("Branch selection", "Choose a branch name for each selected folder.",
            "/" + field);
      }
      branches.put(id, branch.asString());
    }
    return branches;
  }

  /**
   * Starts a preview with its selected tracker pictures and optional local message attachments.
   */
  @PostMapping("/api/development/runs")
  ResponseEntity<RunService.Sent> start(@RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("previewId", "message", "mode", "model", "effort", "endpoints",
        "images", "confirm", "skills", "branch", "attachments", "stagesOff", "workProfile"));
    return ResponseEntity.status(HttpStatus.CREATED).body(runs.start(StrictBody.text(b, "previewId"),
        optional(b, "message"), optional(b, "mode"), optional(b, "model"), optional(b, "effort"), texts(b,
            "endpoints"), b.get("images") == null || b.get("images").isNull() ? null : texts(b, "images"),
        optional(b, "confirm"), skillIds(b), optional(b, "branch"), attachments(b), texts(b, "stagesOff"), optional(b, "workProfile")));
  }

  @PostMapping("/api/development/runs/preview/{previewId}/skills")
  RunService.SkillRecommendations recommendedSkills(@PathVariable String previewId) {
    return runs.recommendSkills(previewId);
  }

  private static List<String> skillIds(JsonNode body) {
    JsonNode value = body.get("skills");
    if (value == null) return null;
    if (!value.isArray() || value.size() > TaskSkills.MAX_SKILLS) {
      throw com.gaterook.core.platform.ProblemException.unprocessable("Task skills",
          "Choose skill IDs from the preview, or send an empty list.", "/skills");
    }
    return texts(body, "skills");
  }

  @GetMapping("/api/development/runs")
  List<RunService.RunView> list() {
    return runs.list();
  }

  @GetMapping("/api/development/runs/{id}")
  RunService.RunView get(@PathVariable String id) {
    return runs.get(id);
  }

  @GetMapping("/api/development/runs/{id}/items")
  RunService.ItemsPage items(@PathVariable String id, @RequestParam(defaultValue = "0") long after) {
    return runs.items(id, after);
  }

  @GetMapping("/api/development/runs/{id}/items/{itemId}/attachments/{index}/image")
  ResponseEntity<byte[]> attachmentImage(@PathVariable String id, @PathVariable String itemId, @PathVariable int index) {
    var image = runs.attachmentImage(id, itemId, index);
    return ResponseEntity.ok().cacheControl(CacheControl.noStore()).header("X-Content-Type-Options", "nosniff")
        .contentType(MediaType.parseMediaType(image.mimeType())).body(image.data());
  }

  /** A message may include one-time file or folder grants and pasted PNG screenshots. */
  @PostMapping("/api/development/runs/{id}/messages")
  RunService.Sent message(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("text", "attachments", "agentGeneration", "onlyAfterSwitch",
        "resumeIfNeeded", "later"));
    return runs.message(id, StrictBody.text(b, "text"), attachments(b), agentGeneration(b),
        flag(b, "onlyAfterSwitch", false), flag(b, "resumeIfNeeded", false), flag(b, "later", false));
  }

  /**
   * Sends a message that waits for the agent now: a turn in progress that takes messages reads it at its next step,
   * any other is interrupted for it.
   */
  @PostMapping("/api/development/runs/{id}/queue/{messageId}/send")
  RunService.RunView sendNow(@PathVariable String id, @PathVariable String messageId) {
    return runs.sendNow(id, messageId);
  }

  /** Takes a message that waits for the agent back: it is never sent. */
  @DeleteMapping("/api/development/runs/{id}/queue/{messageId}")
  RunService.RunView unqueue(@PathVariable String id, @PathVariable String messageId) {
    return runs.unqueue(id, messageId);
  }

  /** Stops one of the agent's subagents, the run item of its call: the agent goes on. */
  @PostMapping("/api/development/runs/{id}/subagents/{itemId}/stop")
  RunService.RunView stopSubagent(@PathVariable String id, @PathVariable String itemId) {
    return runs.stopSubagent(id, itemId);
  }

  /** {@code {itemId, text}}: the answer to the agent's question {@code itemId}. */
  @PostMapping("/api/development/runs/{id}/answers")
  RunService.RunView answer(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("itemId", "text"));
    return runs.answer(id, StrictBody.text(b, "itemId"), StrictBody.text(b, "text"));
  }

  /** {@code {optionId, message?}}: one of the options the request offered; a refusal may carry a note to the agent. */
  @PostMapping("/api/development/runs/{id}/permissions/{itemId}")
  RunService.RunView permission(@PathVariable String id, @PathVariable String itemId, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("optionId", "message"));
    return runs.permission(id, itemId, StrictBody.text(b, "optionId"),
        b.has("message") ? StrictBody.text(b, "message") : null);
  }

  /** {@code {mode?, model?, effort?, confirm?}}: an absent field stays; a blank model or effort is the default. */
  @PatchMapping("/api/development/runs/{id}")
  RunService.RunView configure(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("mode", "model", "effort", "confirm", "agentGeneration"));
    return runs.configure(id, optional(b, "mode"), optional(b, "model"), optional(b, "effort"),
        optional(b, "confirm"), agentGeneration(b));
  }

  /** {@code {stagesOff}}: every stage the person wants off, the others on. */
  @PatchMapping("/api/development/runs/{id}/stages")
  RunService.RunView stages(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("stagesOff", "stage", "round", "policyRevision"));
    if (!b.has("stagesOff")) {
      throw ProblemException.unprocessable("Field stagesOff", "stagesOff is a list of texts.", "/stagesOff");
    }
    return runs.stages(id, texts(b, "stagesOff"), optional(b, "stage"), b.has("round") ? StrictBody.number(b, "round") : null,
        b.has("policyRevision") ? StrictBody.number(b, "policyRevision") : null);
  }

  @PostMapping("/api/development/runs/{id}/stages/profile")
  RunService.RunView profile(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("workProfile", "round"));
    return runs.escalateProfile(id, StrictBody.text(b, "workProfile"), StrictBody.number(b, "round"));
  }

  /**
   * {@code {plan}}: the person approves the plan that waits for them, in the round they read; the work starts. 409 when
   * the agent revised the plan since.
   */
  @PostMapping("/api/development/runs/{id}/plan/approve")
  RunService.RunView approvePlan(@PathVariable String id, @RequestBody(required = false) JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("plan"));
    return runs.approvePlan(id, StrictBody.number(b, "plan"));
  }

  @PostMapping("/api/development/runs/{id}/stages/skip-plan-review")
  RunService.RunView skipPlanReview(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("planRound", "afterBlockers"));
    if (!b.path("afterBlockers").isBoolean()) {
      throw ProblemException.unprocessable("Review decision", "Send whether the plan had blockers when you chose it.",
          "/afterBlockers");
    }
    return runs.skipPlanReview(id, StrictBody.number(b, "planRound"), b.get("afterBlockers").asBoolean());
  }

  /** Asks the agent for the brief, the plan or the report of its work that it ended its turn without. */
  @PostMapping("/api/development/runs/{id}/stages/ask")
  RunService.RunView askForReport(@PathVariable String id) {
    return runs.askForReport(id);
  }

  @PostMapping("/api/development/runs/{id}/stages/retry")
  RunService.RunView retryStages(@PathVariable String id) {
    return runs.retryStages(id);
  }

  @PostMapping("/api/development/runs/{id}/stages/skip-verification")
  RunService.RunView skipVerification(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("stage", "round", "tree"));
    return runs.skipVerification(id, StrictBody.text(b, "stage"), StrictBody.number(b, "round"), optional(b, "tree"));
  }

  /** A run stopped after its rounds of checks goes back to Plan with its findings. */
  @PostMapping("/api/development/runs/{id}/stages/send-back")
  RunService.RunView sendBackToPlan(@PathVariable String id) {
    return runs.sendBackToPlan(id);
  }

  @PostMapping("/api/development/runs/{id}/stages/request-changes")
  RunService.RunView requestStageChanges(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("stage", "round", "text"));
    return runs.requestStageChanges(id, StrictBody.text(b, "stage"), StrictBody.number(b, "round"),
        StrictBody.text(b, "text"));
  }

  /** A run stopped after its rounds of checks gets one more: the agent fixes the findings, then the checks run. */
  @PostMapping("/api/development/runs/{id}/stages/allow-round")
  RunService.RunView allowRound(@PathVariable String id) {
    return runs.allowRound(id);
  }

  /** Close: the person marks the work merged when GateRook can't read its pull request. */
  @PostMapping("/api/development/runs/{id}/close/merged")
  RunService.RunView markMerged(@PathVariable String id) {
    return runs.markMerged(id);
  }

  /** Close failed: the run goes back to Implementation, and the agent is told what failed. */
  @PostMapping("/api/development/runs/{id}/close/back")
  RunService.RunView sendBackFromClose(@PathVariable String id) {
    return runs.sendBackFromClose(id);
  }

  /** Close failed: the person closes the task anyway. */
  @PostMapping("/api/development/runs/{id}/close/anyway")
  RunService.RunView closeAnyway(@PathVariable String id) {
    return runs.closeAnyway(id);
  }

  /** After the merge, the agent checks the work on the test environment with the test plan's cases. */
  @PostMapping("/api/development/runs/{id}/close/environment")
  RunService.RunView checkEnvironment(@PathVariable String id) {
    return runs.checkEnvironment(id);
  }

  /** The retrospective didn't finish: the agent is asked for it again. */
  @PostMapping("/api/development/runs/{id}/close/retro/retry")
  RunService.RunView retryRetro(@PathVariable String id) {
    return runs.retryRetro(id);
  }

  /** The retrospective didn't finish: the task closes without a rule. */
  @PostMapping("/api/development/runs/{id}/close/retro/close")
  RunService.RunView closeWithoutRule(@PathVariable String id) {
    return runs.closeWithoutRule(id);
  }

  /**
   * The person adds the rule the retrospective suggested to the project's rules for agents, and the task closes. 409
   * when the project keeps as many rules as it can.
   */
  @PostMapping("/api/development/runs/{id}/close/rule/add")
  RunService.RunView addRule(@PathVariable String id) {
    return runs.addRule(id);
  }

  /** The person skips the rule the retrospective suggested, and the task closes. */
  @PostMapping("/api/development/runs/{id}/close/rule/skip")
  RunService.RunView skipRule(@PathVariable String id) {
    return runs.skipRule(id);
  }

  @PostMapping("/api/development/runs/{id}/interrupt")
  RunService.RunView interrupt(@PathVariable String id) {
    return runs.interrupt(id);
  }

  /** Applies a mode chosen during a turn at once: the turn is interrupted and continues in that mode. */
  @PostMapping("/api/development/runs/{id}/mode/apply")
  RunService.RunView applyMode(@PathVariable String id) {
    return runs.applyMode(id);
  }

  @PostMapping("/api/development/runs/{id}/stop")
  RunService.RunView stop(@PathVariable String id) {
    return runs.stop(id);
  }

  @PostMapping("/api/development/runs/{id}/resume")
  RunService.RunView resume(@PathVariable String id, @RequestParam(defaultValue = "false") boolean continueStage) {
    return runs.resume(id, continueStage);
  }

  @GetMapping("/api/development/runs/{id}/switch-context")
  RunService.SwitchContext switchContext(@PathVariable String id) {
    return runs.switchContext(id);
  }

  @PostMapping("/api/development/runs/{id}/switch-agent")
  RunService.RunView switchAgent(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("agent", "accountId", "fromAgent", "fromAccountId", "version",
        "contextDigest", "interruptActiveTurn"));
    return runs.switchAgent(id, StrictBody.text(b, "agent"), StrictBody.text(b, "accountId"),
        StrictBody.text(b, "fromAgent"), StrictBody.text(b, "fromAccountId"), StrictBody.number(b, "version"),
        optional(b, "contextDigest"), flag(b, "interruptActiveTurn", false));
  }

  /** Reads, in the background, what was said in the run's conversation in another app while the run isn't running. */
  @PostMapping("/api/development/runs/{id}/catch-up")
  ResponseEntity<Void> catchUp(@PathVariable String id) {
    runs.catchUp(id);
    return ResponseEntity.accepted().build();
  }

  /** {@code {confirm}}: the run's branch name, typed by the person. */
  @PostMapping("/api/development/runs/{id}/discard")
  RunService.RunView discard(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("confirm"));
    return runs.discard(id, optional(b, "confirm"));
  }

  @GetMapping("/api/development/runs/{id}/diff")
  RunService.DiffView diff(@PathVariable String id) {
    return runs.diff(id);
  }

  @GetMapping("/api/development/runs/{id}/diff/file")
  RunService.FileDiffView fileDiff(@PathVariable String id, @RequestParam String path,
      @RequestParam(required = false) String treeSha) {
    return runs.fileDiff(id, path, treeSha);
  }

  @GetMapping("/api/development/runs/{id}/document")
  RunService.DocumentView document(@PathVariable String id, @RequestParam String path) {
    return runs.document(id, path);
  }

  /** A PNG, JPEG, GIF or WebP picture in the run's working directory, which its chat shows. */
  @GetMapping("/api/development/runs/{id}/image")
  ResponseEntity<byte[]> image(@PathVariable String id, @RequestParam String path) {
    var image = runs.image(id, path);
    return ResponseEntity.ok().cacheControl(CacheControl.noStore()).header("X-Content-Type-Options", "nosniff")
        .contentType(MediaType.parseMediaType(image.mimeType())).body(image.data());
  }

  /** {@code {action: "pr", agentGeneration, headSha, treeSha, targets}}: asks the agent to open the pull requests. */
  @PostMapping("/api/development/runs/{id}/agent-publication")
  RunService.Sent publishWithAgent(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("action", "agentGeneration", "headSha", "treeSha", "targets"));
    return runs.publishWithAgent(id, StrictBody.text(b, "action"), StrictBody.number(b, "agentGeneration"),
        StrictBody.text(b, "headSha"), StrictBody.text(b, "treeSha"), targets(b));
  }

  /** {@code {headSha, treeSha, targets}}: the plan's local merge head and tree, and a local branch per repository. */
  @PostMapping("/api/development/runs/{id}/merge")
  RunService.Merged merge(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("headSha", "treeSha", "targets"));
    return runs.mergeLocally(id, StrictBody.text(b, "headSha"), StrictBody.text(b, "treeSha"), targets(b));
  }

  /** {@code {repository, branch, sha}}: brings a local branch at that tip into one repository of the run. */
  @PostMapping("/api/development/runs/{id}/bring-in")
  RunService.BroughtIn bringIn(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("repository", "branch", "sha"));
    return runs.bringIn(id, StrictBody.text(b, "repository"),
        new RunService.BranchTip(StrictBody.text(b, "branch"), StrictBody.text(b, "sha")));
  }

  /** {@code {repository}}: cancels the merge a bring-in left waiting for its conflicts. */
  @PostMapping("/api/development/runs/{id}/bring-in/cancel")
  RunService.RunView cancelBringIn(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("repository"));
    return runs.cancelBringIn(id, StrictBody.text(b, "repository"));
  }

  private static Map<String, RunService.BranchTip> targets(JsonNode b) {
    JsonNode targets = b.get("targets");
    if (targets == null || !targets.isObject()) {
      throw ProblemException.unprocessable("Branch selection", "Send target branches by repository ID.", "/targets");
    }
    Map<String, RunService.BranchTip> choices = new HashMap<>();
    for (String repo : targets.propertyNames()) {
      JsonNode choice = StrictBody.object(targets.get(repo), Set.of("branch", "sha"));
      choices.put(repo, new RunService.BranchTip(StrictBody.text(choice, "branch"), StrictBody.text(choice, "sha")));
    }
    return choices;
  }

  @GetMapping("/api/development/runs/{id}/handoff/plan")
  RunService.HandOffPlan handOffPlan(@PathVariable String id) {
    return runs.handOffPlan(id);
  }

  /**
   * {@code {headSha, treeSha, commitMessage, pullRequest?, draft?, pullRequestBody?, pullRequestTargets?, comment?, moveId?, worklog?}}:
   * the plan's commit and tree, the commit message, whether to open a pull request (default yes), as a draft (default
   * no) and with what description (the plan's when absent), the comment on the issue (none when absent), one of the
   * plan's moves and whether to log the run's time on the issue (the connection's setting when absent).
   */
  @PostMapping("/api/development/runs/{id}/handoff")
  RunService.HandedOff handOff(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("headSha", "treeSha", "commitMessage", "pullRequest", "draft",
        "pullRequestBody", "pullRequestTargets", "comment", "moveId", "worklog"));
    return runs.handOff(id, StrictBody.text(b, "headSha"), StrictBody.text(b, "treeSha"),
        StrictBody.text(b, "commitMessage"), flag(b, "pullRequest", true), flag(b, "draft", false),
        optional(b, "pullRequestBody"), branchChoices(b, "pullRequestTargets"), optional(b, "comment"),
        optional(b, "moveId"),
        b.get("worklog") == null || b.get("worklog").isNull() ? null : flag(b, "worklog", false));
  }

  @GetMapping("/api/development/runs/{id}/approvals")
  List<RunService.ApprovalRow> approvals(@PathVariable String id) {
    return runs.approvals(id);
  }

  @GetMapping("/api/development/summary")
  RunService.Summary summary() {
    return runs.summary();
  }

  /** The desktop app's main process opens a run's worktree in another app; 404 for an unknown or changed run. */
  @GetMapping("/internal/development-runs/{runId}/worktree")
  WorktreePath worktree(@PathVariable String runId) {
    return new WorktreePath(runs.worktreeOf(runId).toString());
  }

  /** The desktop app's main process opens the compare page a hand-off left; 404 when there is none. */
  @GetMapping("/internal/development-runs/{runId}/compare-url")
  ComparePage compareUrl(@PathVariable String runId, @RequestParam(required = false) String folderId) {
    return new ComparePage(runs.handOffUrl(runId, folderId, false));
  }

  @GetMapping("/internal/development-runs/{runId}/pull-request-url")
  ComparePage pullRequestUrl(@PathVariable String runId, @RequestParam(required = false) String folderId) {
    return new ComparePage(runs.handOffUrl(runId, folderId, true));
  }

  /** A yes or no that may be absent. */
  private static boolean flag(JsonNode body, String name, boolean absent) {
    JsonNode v = body.get(name);
    if (v == null || v.isNull()) {
      return absent;
    }
    if (!v.isBoolean()) {
      throw com.gaterook.core.platform.ProblemException.unprocessable("Field " + name, name + " is true or false.",
          "/" + name);
    }
    return v.asBoolean();
  }

  private static List<RunService.MessageAttachment> attachments(JsonNode body) {
    JsonNode v = body.get("attachments");
    if (v == null || v.isNull()) {
      return List.of();
    }
    if (!v.isArray()) {
      throw ProblemException.unprocessable("Field attachments", "Send a list of attachments.", "/attachments");
    }
    List<RunService.MessageAttachment> out = new ArrayList<>();
    for (JsonNode e : v) {
      JsonNode a = StrictBody.object(e, Set.of("token", "clipboardPng"));
      if (a.size() != 1) {
        throw ProblemException.unprocessable("Field attachments", "Send a file token or a pasted PNG for each "
            + "attachment.", "/attachments/" + out.size());
      }
      out.add(a.has("token") ? new RunService.MessageAttachment.Grant(StrictBody.text(a, "token"))
          : new RunService.MessageAttachment.ClipboardPng(StrictBody.text(a, "clipboardPng")));
    }
    return out;
  }

  /** Clients predating switching address the original agent only. */
  private static long agentGeneration(JsonNode body) {
    return body.has("agentGeneration") ? StrictBody.number(body, "agentGeneration") : 0;
  }

  /** A text field that may be absent or null. */
  private static String optional(JsonNode body, String name) {
    JsonNode v = body.get(name);
    if (v == null || v.isNull()) {
      return null;
    }
    if (!v.isString()) {
      throw com.gaterook.core.platform.ProblemException.unprocessable("Field " + name, name + " is text.", "/" + name);
    }
    return v.asString();
  }

  /** A list of texts that may be absent. */
  private static List<String> texts(JsonNode body, String name) {
    JsonNode v = body.get(name);
    if (v == null || v.isNull()) {
      return List.of();
    }
    if (!v.isArray()) {
      throw com.gaterook.core.platform.ProblemException.unprocessable("Field " + name, name + " is a list of texts.",
          "/" + name);
    }
    List<String> out = new ArrayList<>();
    for (JsonNode e : v) {
      if (!e.isString()) {
        throw com.gaterook.core.platform.ProblemException.unprocessable("Field " + name, name
            + " is a list of texts.", "/" + name);
      }
      out.add(e.asString());
    }
    return out;
  }
}
