package com.gaterook.core.admin.teams;

import com.gaterook.core.teams.ShareRoleRequests;
import java.util.List;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RegisterReflectionForBinding({ShareRoleRequests.Managed.class, ShareRoleRequests.Request.class})
class ShareRolesController {
  private final ShareRoleRequests roles;

  ShareRolesController(ShareRoleRequests roles) { this.roles = roles; }

  @GetMapping("/api/teams/orgs/{org}/managed-shares")
  List<ShareRoleRequests.Managed> managed(@PathVariable String org) { return roles.managed(org); }

  @GetMapping("/api/teams/orgs/{org}/share-role-requests")
  List<ShareRoleRequests.Request> requests(@PathVariable String org) { return roles.list(org); }

  @PostMapping("/api/teams/orgs/{org}/share-role-requests/{id}/decline")
  @ResponseStatus(HttpStatus.NO_CONTENT)
  void decline(@PathVariable String org, @PathVariable String id) { roles.decline(org, id); }
}
