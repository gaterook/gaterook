package com.gaterook.core.admin.development;

import com.gaterook.core.development.BranchTip;
import com.gaterook.core.development.RepositoryWorkflow;
import com.gaterook.core.development.RunService;
import com.gaterook.core.development.TaskSkills;
import com.gaterook.core.development.WorkflowNote;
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
import org.springframework.web.bind.annotation.PutMapping;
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
    RunService.EndpointChoice.class, RunService.RunView.class, RunService.QueuedView.class,
    RunService.QueuedAttachment.class, TaskSkills.Skill.class, RunService.SkillRecommendations.class,
    RunService.Sent.class, RunService.ItemView.class, RunService.ItemsPage.class, RunService.ChangedFile.class,
    RunService.DiffView.class, RunService.FileDiffView.class, RunService.DocumentView.class,
    RunService.ActionChoices.class, RunService.RepositoryPlan.class, RunService.PullReview.class,
    RunService.PullStatus.class, RunService.PullView.class, RunService.ApprovalRow.class, RunService.Summary.class, RunService.ActiveTask.class,
    RunService.DeliveryView.class, RunService.DeliveryRequest.class,
    RunService.SwitchContext.class, RepositoryWorkflow.class, WorkflowNote.class,
    RunsController.WorktreePath.class, RunsController.RememberedMode.class, RunsController.SaveWorkflowNote.class})
class RunsController {

  /** A run's worktree, for the desktop app's Open in. */
  record WorktreePath(String path) {}

  /** The permission mode new tasks start in. */
  record RememberedMode(String mode) {}

  /**
   * A workflow note the person sets for a repository of the run, by the repository's id, or clears with a blank
   * {@code text}; {@code previous} is the note the page read, absent, {@code null} or empty when it read none.
   */
  record SaveWorkflowNote(String repository, String kind, String text, String previous) {}

  private final RunService runs;

  RunsController(RunService runs) {
    this.runs = runs;
  }

  /**
   * An omitted folder selection uses the project defaults. Earlier clients may name one {@code folderId}. {@code from}
   * is the preview on screen this one replaces after another choice.
   */
  @PostMapping("/api/development/runs/preview")
  RunService.Preview preview(@RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("connection", "key", "agent", "accountId", "folderId", "folderIds",
        "folderTokens", "baseBranches", "from"));
    String legacyId = optional(b, "folderId");
    List<String> ids = b.has("folderIds") ? texts(b, "folderIds") : null;
    if (legacyId != null) {
      if (ids != null || b.has("folderTokens")) {
        throw ProblemException.unprocessable("Project folders", "Send only one folder selection.", "/folderIds");
      }
      ids = List.of(legacyId);
    }
    return runs.preview(StrictBody.text(b, "connection"), StrictBody.text(b, "key"), optional(b, "agent"),
        optional(b, "accountId"), ids, texts(b, "folderTokens"), branchChoices(b, "baseBranches"), optional(b, "from"));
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
    JsonNode b = StrictBody.object(body, Set.of("previewId", "message", "mode", "model", "effort", "ultraMode",
        "fastMode", "endpoints", "images", "confirm", "skills", "branch", "attachments", "turboCode", "turboConcurrency"));
    return ResponseEntity.status(HttpStatus.CREATED).body(runs.start(StrictBody.text(b, "previewId"),
        optional(b, "message"), optional(b, "mode"), optional(b, "model"), optional(b, "effort"),
        flag(b, "ultraMode", null), flag(b, "fastMode", null), texts(b, "endpoints"),
        b.get("images") == null || b.get("images").isNull() ? null : texts(b, "images"),
        optional(b, "confirm"), skillIds(b), optional(b, "branch"), attachments(b),
        flag(b, "turboCode", false), b.has("turboConcurrency") ? StrictBody.number(b, "turboConcurrency") : 25));
  }

  @PostMapping("/api/development/runs/preview/{previewId}/skills")
  RunService.SkillRecommendations recommendedSkills(@PathVariable String previewId) {
    return runs.recommendSkills(previewId);
  }

  /** The mode the person chose, kept for every new task. */
  @PutMapping("/api/development/runs/mode")
  RememberedMode mode(@RequestBody JsonNode body) {
    JsonNode request = StrictBody.object(body, Set.of("mode", "confirm"));
    return new RememberedMode(runs.rememberMode(StrictBody.text(request, "mode"), optional(request, "confirm")));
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

  /** An absent field keeps its value. A blank model or effort selects the default. */
  @PatchMapping("/api/development/runs/{id}")
  RunService.RunView configure(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("mode", "model", "effort", "ultraMode", "fastMode", "confirm",
        "agentGeneration"));
    return runs.configure(id, optional(b, "mode"), optional(b, "model"), optional(b, "effort"),
        flag(b, "ultraMode", null), flag(b, "fastMode", null), optional(b, "confirm"), agentGeneration(b));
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
  RunService.RunView resume(@PathVariable String id) {
    return runs.resume(id);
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
    JsonNode b = StrictBody.object(body, Set.of("action", "agentGeneration", "headSha", "treeSha", "targets", "prMode"));
    return runs.publishWithAgent(id, StrictBody.text(b, "action"), StrictBody.number(b, "agentGeneration"),
        StrictBody.text(b, "headSha"), StrictBody.text(b, "treeSha"), targets(b), b.has("prMode") ? StrictBody.text(b, "prMode") : null);
  }

  @GetMapping("/api/development/runs/{id}/repositories/{repository}/pull-request")
  RunService.PullStatus repositoryPull(@PathVariable String id, @PathVariable String repository,
      @RequestParam(required = false) String manualTree) {
    return runs.repositoryPull(id, repository, manualTree);
  }

  @PostMapping("/api/development/runs/{id}/repositories/{repository}/pull-request/merge")
  RunService.PullView mergePull(@PathVariable String id, @PathVariable String repository, @RequestBody JsonNode body) {
    return changePull(id, repository, RunService.PullAction.MERGE, body);
  }

  @PostMapping("/api/development/runs/{id}/repositories/{repository}/pull-request/draft")
  RunService.PullView draftPull(@PathVariable String id, @PathVariable String repository, @RequestBody JsonNode body) {
    return changePull(id, repository, RunService.PullAction.DRAFT, body);
  }

  private RunService.PullView changePull(String id, String repository, RunService.PullAction action, JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("agentGeneration", "number", "url", "base", "headSha"));
    return runs.changePull(id, repository, action, StrictBody.number(b, "agentGeneration"), StrictBody.number(b, "number"),
        StrictBody.text(b, "url"), StrictBody.text(b, "base"), StrictBody.text(b, "headSha"));
  }

  private static Map<String, BranchTip> targets(JsonNode b) {
    JsonNode targets = b.get("targets");
    if (targets == null || !targets.isObject()) {
      throw ProblemException.unprocessable("Branch selection", "Send target branches by repository ID.", "/targets");
    }
    Map<String, BranchTip> choices = new HashMap<>();
    for (String repo : targets.propertyNames()) {
      JsonNode choice = StrictBody.object(targets.get(repo), Set.of("branch", "sha"));
      choices.put(repo, new BranchTip(StrictBody.text(choice, "branch"), StrictBody.text(choice, "sha")));
    }
    return choices;
  }

  @GetMapping("/api/development/runs/{id}/actions")
  RunService.ActionChoices actions(@PathVariable String id) {
    return runs.actions(id);
  }

  @GetMapping("/api/development/runs/{id}/approvals")
  List<RunService.ApprovalRow> approvals(@PathVariable String id) {
    return runs.approvals(id);
  }

  @GetMapping("/api/development/runs/{id}/delivery")
  RunService.DeliveryView delivery(@PathVariable String id) {
    return runs.delivery(id);
  }

  @GetMapping("/api/development/runs/{id}/workflow-notes")
  List<RepositoryWorkflow> workflowNotes(@PathVariable String id) {
    return runs.workflowNotes(id);
  }

  @PutMapping("/api/development/runs/{id}/workflow-notes")
  List<RepositoryWorkflow> saveWorkflowNote(@PathVariable String id, @RequestBody SaveWorkflowNote request) {
    return runs.saveWorkflowNote(id, request.repository(), request.kind(), request.text(), request.previous());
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

  /** A yes or no that may be absent. */
  private static Boolean flag(JsonNode body, String name, Boolean absent) {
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
