package com.gaterook.core.admin.teams;

import com.gaterook.core.teams.Organizations;
import java.util.List;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/**
 * Companies and groups, administered in the app (docs/teams.md §6, §13): the person's organizations, their members,
 * roles, invitations and join requests, the domains and tenants bound to a company, teams and their members, policy
 * and the audit log. The Team Service checks the person's role for every change; a change of a versioned object
 * names the version the person saw ({@code If-Match}).
 */
@RestController
@RegisterReflectionForBinding({Organizations.Org.class, Organizations.Person.class, Organizations.Member.class,
    Organizations.Source.class, Organizations.Team.class, Organizations.TeamMember.class,
    Organizations.Invitation.class, Organizations.JoinRequest.class, Organizations.AuditEvent.class,
    Organizations.AuditPage.class, OrganizationsController.NewOrg.class, OrganizationsController.OrgChange.class,
    OrganizationsController.Invite.class, OrganizationsController.Role.class, OrganizationsController.Name.class,
    OrganizationsController.Decision.class})
class OrganizationsController {

  /** {@code kind}: {@code company} or {@code group}. */
  record NewOrg(String name, String kind) {}

  /** {@code version}: the version the person saw, here or as {@code If-Match}. */
  record OrgChange(String name, Boolean allowExternal, String version) {}

  record Invite(List<String> addresses, String role) {}

  record Role(String role) {}

  record Name(String name) {}

  record Decision(Boolean approve) {}

  private final Organizations orgs;

  OrganizationsController(Organizations orgs) {
    this.orgs = orgs;
  }

  @GetMapping("/api/orgs")
  List<Organizations.Org> list() {
    return orgs.list();
  }

  @PostMapping("/api/orgs")
  ResponseEntity<Organizations.Org> create(@RequestBody NewOrg request) {
    return ResponseEntity.status(HttpStatus.CREATED).body(orgs.create(request == null ? null : request.name(),
        request == null ? null : request.kind()));
  }

  @GetMapping("/api/orgs/{org}")
  Organizations.Org get(@PathVariable String org) {
    return orgs.get(org);
  }

  @PatchMapping("/api/orgs/{org}")
  Organizations.Org update(@PathVariable String org, @RequestBody OrgChange request,
      @RequestHeader(value = "If-Match", required = false) String version) {
    String seen = version != null ? unquote(version) : request == null ? null : request.version();
    return orgs.update(org, request == null ? null : request.name(), request == null ? null
        : request.allowExternal(), seen);
  }

  @DeleteMapping("/api/orgs/{org}")
  ResponseEntity<Void> delete(@PathVariable String org) {
    orgs.delete(org);
    return ResponseEntity.noContent().build();
  }

  /** Binds the signed-in person's own domain or tenant to the company. */
  @PostMapping("/api/orgs/{org}/sources")
  ResponseEntity<Organizations.Source> bindSource(@PathVariable String org) {
    return ResponseEntity.status(HttpStatus.CREATED).body(orgs.bindSource(org));
  }

  @DeleteMapping("/api/orgs/{org}/sources/{source}")
  ResponseEntity<Void> removeSource(@PathVariable String org, @PathVariable String source) {
    orgs.removeSource(org, source);
    return ResponseEntity.noContent().build();
  }

  @PostMapping("/api/orgs/{org}/invitations")
  ResponseEntity<Void> invite(@PathVariable String org, @RequestBody Invite request) {
    orgs.invite(org, request == null ? null : request.addresses(), request == null ? null : request.role());
    return ResponseEntity.status(HttpStatus.CREATED).build();
  }

  @PatchMapping("/api/orgs/{org}/members/{account}")
  Organizations.Member setRole(@PathVariable String org, @PathVariable String account, @RequestBody Role request) {
    return orgs.setRole(org, account, request == null ? null : request.role());
  }

  @DeleteMapping("/api/orgs/{org}/members/{account}")
  ResponseEntity<Void> removeMember(@PathVariable String org, @PathVariable String account) {
    orgs.removeMember(org, account);
    return ResponseEntity.noContent().build();
  }

  @PostMapping("/api/orgs/{org}/leave")
  ResponseEntity<Void> leave(@PathVariable String org) {
    orgs.leave(org);
    return ResponseEntity.noContent().build();
  }

  @PostMapping("/api/orgs/{org}/join-requests")
  ResponseEntity<Void> askToJoin(@PathVariable String org) {
    orgs.askToJoin(org);
    return ResponseEntity.status(HttpStatus.ACCEPTED).build();
  }

  @GetMapping("/api/orgs/{org}/join-requests")
  List<Organizations.JoinRequest> joinRequests(@PathVariable String org) {
    return orgs.joinRequests(org);
  }

  @PostMapping("/api/org-join-requests/{id}/decision")
  ResponseEntity<Void> decide(@PathVariable String id, @RequestBody Decision request) {
    orgs.decide(id, request != null && Boolean.TRUE.equals(request.approve()));
    return ResponseEntity.noContent().build();
  }

  @GetMapping("/api/org-invitations")
  List<Organizations.Invitation> invitations() {
    return orgs.invitations();
  }

  @PostMapping("/api/org-invitations/{id}/acceptance")
  Organizations.Org accept(@PathVariable String id) {
    return orgs.accept(id);
  }

  @PostMapping("/api/org-invitations/{id}/decline")
  ResponseEntity<Void> decline(@PathVariable String id) {
    orgs.decline(id);
    return ResponseEntity.noContent().build();
  }

  @PostMapping("/api/orgs/{org}/teams")
  ResponseEntity<Organizations.Team> createTeam(@PathVariable String org, @RequestBody Name request) {
    return ResponseEntity.status(HttpStatus.CREATED).body(orgs.createTeam(org, request == null ? null
        : request.name()));
  }

  @PatchMapping("/api/orgs/{org}/teams/{team}")
  Organizations.Team renameTeam(@PathVariable String org, @PathVariable String team, @RequestBody Name request) {
    return orgs.renameTeam(team, request == null ? null : request.name());
  }

  @DeleteMapping("/api/orgs/{org}/teams/{team}")
  ResponseEntity<Void> deleteTeam(@PathVariable String org, @PathVariable String team) {
    orgs.deleteTeam(team);
    return ResponseEntity.noContent().build();
  }

  @PutMapping("/api/orgs/{org}/teams/{team}/members/{account}")
  ResponseEntity<Void> setTeamMember(@PathVariable String org, @PathVariable String team,
      @PathVariable String account, @RequestBody(required = false) Role request) {
    orgs.setTeamMember(team, account, request == null ? null : request.role());
    return ResponseEntity.noContent().build();
  }

  @DeleteMapping("/api/orgs/{org}/teams/{team}/members/{account}")
  ResponseEntity<Void> removeTeamMember(@PathVariable String org, @PathVariable String team,
      @PathVariable String account) {
    orgs.removeTeamMember(team, account);
    return ResponseEntity.noContent().build();
  }

  @GetMapping("/api/orgs/{org}/policy")
  JsonNode policy(@PathVariable String org) {
    return orgs.policy(org);
  }

  @PutMapping("/api/orgs/{org}/policy")
  JsonNode setPolicy(@PathVariable String org, @RequestBody JsonNode policy,
      @RequestHeader(value = "If-Match", required = false) String version) {
    return orgs.setPolicy(org, policy, unquote(version));
  }

  @GetMapping("/api/orgs/{org}/teams/{team}/policy")
  JsonNode teamPolicy(@PathVariable String org, @PathVariable String team) {
    return orgs.teamPolicy(team);
  }

  @PutMapping("/api/orgs/{org}/teams/{team}/policy")
  JsonNode setTeamPolicy(@PathVariable String org, @PathVariable String team, @RequestBody JsonNode policy,
      @RequestHeader(value = "If-Match", required = false) String version) {
    return orgs.setTeamPolicy(team, policy, unquote(version));
  }

  @GetMapping("/api/orgs/{org}/audit")
  Organizations.AuditPage audit(@PathVariable String org, @RequestParam(required = false) String after) {
    return orgs.audit(org, after);
  }

  private static String unquote(String etag) {
    if (etag == null) {
      return null;
    }
    String t = etag.strip();
    return t.length() >= 2 && t.startsWith("\"") && t.endsWith("\"") ? t.substring(1, t.length() - 1) : t;
  }
}
