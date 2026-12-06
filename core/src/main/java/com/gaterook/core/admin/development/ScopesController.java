package com.gaterook.core.admin.development;

import com.gaterook.core.development.Trackers;
import java.util.List;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/**
 * The projects or repositories of a connection and what was set for each. A scope's key ({@code acme/api}) travels in
 * the body, never as a path segment; its folder only as the grant token of the folder the person picked in the
 * desktop app's dialog ({@code chooseProjectFolder}), never as a path.
 */
@RestController
@RegisterReflectionForBinding({Trackers.ScopeView.class, ScopesController.Save.class, ScopesController.Branches.class,
    Trackers.BranchList.class})
class ScopesController {

  /**
   * The settings of one scope as plain strings; blank clears one. {@code folderToken} is absent to keep the folder;
   * {@code version} is {@code null} for a first save; {@code rules} names the rules for agents to keep, and is absent
   * to keep them all.
   */
  record Save(String scope, String folderToken, String baseBranch, String defaultAgent, String defaultAccountId,
      Long version, List<Trackers.FolderChoice> folders, List<String> rules) {}

  record Branches(String scope, String id, String folderToken) {}

  private final Trackers trackers;

  ScopesController(Trackers trackers) {
    this.trackers = trackers;
  }

  @GetMapping("/api/development/connections/{id}/scopes")
  List<Trackers.ScopeView> scopes(@PathVariable String id) {
    return trackers.scopes(id);
  }

  @PutMapping("/api/development/connections/{id}/scopes")
  Trackers.ScopeView save(@PathVariable String id, @RequestBody Save request) {
    return trackers.saveScope(id, request.scope(), request.folderToken(), request.baseBranch(),
        request.defaultAgent(), request.defaultAccountId(), request.version(), request.folders(), request.rules());
  }

  @PostMapping("/api/development/connections/{id}/scopes/branches")
  Trackers.BranchList branches(@PathVariable String id, @RequestBody Branches request) {
    return trackers.branches(id, request.scope(), request.id(), request.folderToken());
  }
}
