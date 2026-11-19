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
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/**
 * Companies and groups, administered in the app (docs/teams.md §6, §13): the person's organizations as this computer
 * verified them, their members, invitations and join requests, the domains and tenants bound to a company, teams and
 * their members, policy, the organization's history and the audit log. Every change is an operation this computer
 * signs.
 *
 * <p>What gives someone access, or widens it, is Electron main's alone ({@code /internal/teams/actions}): creating an
 * organization, inviting and admitting people, making someone a host, everything about the admins (who they are, how
 * many sign, the recovery code, deleting the organization), turning external members on, letting hosts admit
 * colleagues, binding a domain or tenant, a looser policy, and putting somebody in a team or making them its admin.
 * The page narrows: it removes members, withdraws invitations, denies requests, leaves, turns external members off,
 * keeps admissions to the admins, unbinds a source, sets a policy as strict or stricter, and takes people out of a
 * team or its administration. A route asked to widen answers "Confirm in the desktop app".
 */
@RestController
@RegisterReflectionForBinding({Organizations.Org.class, Organizations.Person.class, Organizations.Member.class,
    Organizations.Source.class, Organizations.Team.class, Organizations.TeamMember.class,
    Organizations.Invitation.class, Organizations.JoinRequest.class, Organizations.AuditEvent.class,
    Organizations.AuditPage.class, Organizations.Key.class, Organizations.Signer.class,
    Organizations.Waiting.class, Organizations.FirstContact.class, Organizations.FirstContact.Admin.class,
    Organizations.Proposal.class, Organizations.HistoryEntry.class, Organizations.Created.class,
    OrganizationsController.OrgChange.class, OrganizationsController.Pin.class,
    OrganizationsController.Acceptance.class, OrganizationsController.Role.class,
    OrganizationsController.Name.class, OrganizationsController.Decision.class, Organizations.DirectoryShare.class,
    Organizations.DirectorySource.class, Organizations.DirectoryRole.class, Organizations.DirectoryRecipient.class})
class OrganizationsController {

  /** {@code admissionHosts}: {@code none} or {@code internal}. */
  record OrgChange(String name, Boolean allowExternal, String admissionHosts) {}

  /** {@code genesis}: what the first-contact view showed. */
  record Pin(String genesis) {}

  /** Accepting an invitation to {@code org} after looking at it: {@code genesis} is what was shown. */
  record Acceptance(String org, String genesis) {}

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

  @GetMapping("/api/orgs/{org}")
  Organizations.Org get(@PathVariable String org) {
    return orgs.get(org);
  }

  @GetMapping("/api/orgs/{org}/shares")
  List<Organizations.DirectoryShare> shares(@PathVariable String org) {
    return orgs.shareDirectory(org);
  }

  /** Who administers the organization and its company code, before this computer follows it. */
  @GetMapping("/api/orgs/{org}/first-contact")
  Organizations.FirstContact firstContact(@PathVariable String org) {
    return orgs.firstContact(org);
  }

  /** This computer follows the organization the person looked at. */
  @PostMapping("/api/orgs/{org}/follow")
  Organizations.Org follow(@PathVariable String org, @RequestBody Pin request) {
    return orgs.follow(org, request == null ? null : request.genesis());
  }

  @PatchMapping("/api/orgs/{org}")
  Organizations.Org update(@PathVariable String org, @RequestBody OrgChange request) {
    return orgs.update(org, request == null ? null : request.name(), request == null ? null
        : request.allowExternal(), request == null ? null : request.admissionHosts());
  }

  /**
   * Binding the signed-in person's own domain or tenant to a company makes its people the company's own: a confirmed
   * action ({@code org-widen}), which this route only names.
   */
  @PostMapping("/api/orgs/{org}/sources")
  ResponseEntity<Organizations.Source> bindSource(@PathVariable String org) {
    throw com.gaterook.core.platform.ProblemException.unprocessable("Confirm in the desktop app", "Binding a domain "
        + "or tenant to a company is confirmed in the GateRook desktop app.", null);
  }

  @DeleteMapping("/api/orgs/{org}/sources/{source}")
  ResponseEntity<Void> removeSource(@PathVariable String org, @PathVariable String source) {
    orgs.removeSource(org, source);
    return ResponseEntity.noContent().build();
  }

  /** Withdraws an invitation that waits. */
  @DeleteMapping("/api/orgs/{org}/invitations/{invitation}")
  ResponseEntity<Void> uninvite(@PathVariable String org, @PathVariable String invitation) {
    orgs.uninvite(org, invitation);
    return ResponseEntity.noContent().build();
  }

  @DeleteMapping("/api/orgs/{org}/members/{member}")
  ResponseEntity<Void> removeMember(@PathVariable String org, @PathVariable String member) {
    orgs.removeMember(org, member);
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

  /** Denies a request to join; admitting someone is a confirmed action. */
  @PostMapping("/api/org-join-requests/{id}/decision")
  ResponseEntity<Void> decide(@PathVariable String id, @RequestBody Decision request) {
    if (request != null && Boolean.TRUE.equals(request.approve())) {
      throw com.gaterook.core.platform.ProblemException.conflict("Confirm in the app", "Admitting someone is "
          + "confirmed in the GateRook app.");
    }
    orgs.deny(id);
    return ResponseEntity.noContent().build();
  }

  @GetMapping("/api/org-invitations")
  List<Organizations.Invitation> invitations() {
    return orgs.invitations();
  }

  @PostMapping("/api/org-invitations/{id}/acceptance")
  Organizations.Org accept(@PathVariable String id, @RequestBody Acceptance request) {
    return orgs.accept(id, request == null ? null : request.org(), request == null ? null : request.genesis());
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
    return orgs.renameTeam(org, team, request == null ? null : request.name());
  }

  @DeleteMapping("/api/orgs/{org}/teams/{team}")
  ResponseEntity<Void> deleteTeam(@PathVariable String org, @PathVariable String team) {
    orgs.deleteTeam(org, team);
    return ResponseEntity.noContent().build();
  }

  @PutMapping("/api/orgs/{org}/teams/{team}/members/{member}")
  ResponseEntity<Void> setTeamMember(@PathVariable String org, @PathVariable String team,
      @PathVariable String member, @RequestBody(required = false) Role request) {
    orgs.setTeamMember(org, team, member, request == null ? null : request.role());
    return ResponseEntity.noContent().build();
  }

  @DeleteMapping("/api/orgs/{org}/teams/{team}/members/{member}")
  ResponseEntity<Void> removeTeamMember(@PathVariable String org, @PathVariable String team,
      @PathVariable String member) {
    orgs.removeTeamMember(org, team, member);
    return ResponseEntity.noContent().build();
  }

  @GetMapping("/api/orgs/{org}/policy")
  JsonNode policy(@PathVariable String org) {
    return orgs.policy(org);
  }

  @PutMapping("/api/orgs/{org}/policy")
  JsonNode setPolicy(@PathVariable String org, @RequestBody JsonNode policy) {
    return orgs.setPolicy(org, policy);
  }

  @GetMapping("/api/orgs/{org}/teams/{team}/policy")
  JsonNode teamPolicy(@PathVariable String org, @PathVariable String team) {
    return orgs.teamPolicy(team);
  }

  @PutMapping("/api/orgs/{org}/teams/{team}/policy")
  JsonNode setTeamPolicy(@PathVariable String org, @PathVariable String team, @RequestBody JsonNode policy) {
    return orgs.setTeamPolicy(org, team, policy);
  }

  /** The organization's history as this computer verified it, newest first. */
  @GetMapping("/api/orgs/{org}/history")
  List<Organizations.HistoryEntry> history(@PathVariable String org) {
    return orgs.history(org);
  }

  /** The root operations that wait for more admins. */
  @GetMapping("/api/orgs/{org}/proposals")
  List<Organizations.Proposal> proposals(@PathVariable String org) {
    return orgs.proposals(org);
  }

  @DeleteMapping("/api/orgs/{org}/proposals/{proposal}")
  ResponseEntity<Void> withdrawProposal(@PathVariable String org, @PathVariable String proposal) {
    orgs.withdrawProposal(org, proposal);
    return ResponseEntity.noContent().build();
  }

  @GetMapping("/api/orgs/{org}/audit")
  Organizations.AuditPage audit(@PathVariable String org, @RequestParam(required = false) String after) {
    return orgs.audit(org, after);
  }
}
