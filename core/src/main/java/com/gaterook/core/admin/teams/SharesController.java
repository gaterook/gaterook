package com.gaterook.core.admin.teams;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.Shares;
import com.gaterook.core.teams.TeamActions;
import com.gaterook.teams.protocol.Distribution;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.List;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/**
 * Sharing endpoints with teammates (docs/teams.md §6–§9), the source's side: offering an endpoint, the requests to
 * it as this home verified them, pausing, revoking, and access windows of "ask me each time" shares.
 *
 * <p>What gives someone access, or widens it, is Electron main's alone ({@code /internal/teams/actions}): approving a
 * request, opening access for a use of an "ask me each time" share, resuming a paused share, loosening how a share
 * runs, sharing more tools, accepting a proxy role. Main asks for the action's description, shows it in the operating
 * system's verification prompt, and runs it only after the person verified themself; the page can't reach
 * {@code /internal/**}. The page itself may only narrow: deny, pause, revoke, close a window, make a share stricter.
 */
@RestController
@RegisterReflectionForBinding({Shares.Share.class, Shares.Grant.class, Shares.Request.class, Shares.Invitee.class,
    Shares.Offered.class, Shares.ToolAccess.class, Shares.WindowRequest.class, TeamActions.Action.class, TeamActions.OrgChange.class,
    TeamActions.Copy.class,
    Distribution.Audience.class, Distribution.Participant.class, Shares.Create.class, Shares.Left.class,
    Shares.TransferPlan.class, Shares.TransferItem.class, SharesController.Planned.class,
    SharesController.Confirmed.class,
    SharesController.Stricter.class, TeamActions.Described.class})
class SharesController {

  /** An action and what the person confirmed about it ({@link TeamActions.Described#confirmed}). */
  record Confirmed(TeamActions.Action action, String confirmed) {}

  /** Settings of a share the page may change by itself: only towards the stricter value. */
  record Stricter(String approvals, String access, String updates) {}

  /** The tools to change: each one's ceiling ({@code OFF} for not shared). */
  record Tools(List<Shares.Offered> tools) {}

  /** The endpoint and tools of a share being made, whose copy's plan the page shows before sharing. */
  record Planned(String endpoint, List<Shares.Offered> tools) {}

  private final Shares shares;
  private final TeamActions actions;

  SharesController(Shares shares, TeamActions actions) {
    this.shares = shares;
    this.actions = actions;
  }

  @GetMapping("/api/teams/shares")
  List<Shares.Share> list() {
    return shares.list();
  }

  /**
   * Offers an endpoint: nobody gets access before the person approves their request (through main). A share an
   * administrator manages lets its people in by itself, so making one is main's ({@code share-create-hosts}).
   */
  @PostMapping("/api/teams/shares")
  ResponseEntity<Shares.Share> create(@RequestBody Shares.Create r) {
    if (r == null) {
      throw ProblemException.unprocessable("Nothing to share", "Choose an endpoint and the people to share with.",
          null);
    }
    Instant expires = null;
    if (r.expiresAt() != null && !r.expiresAt().isBlank()) {
      try {
        expires = Instant.parse(r.expiresAt());
      } catch (DateTimeParseException e) {
        throw ProblemException.unprocessable("Expiry", "The expiry isn't a time.", "/expiresAt");
      }
    }
    return ResponseEntity.status(HttpStatus.CREATED).body(shares.createFromRenderer(r, expires));
  }

  /**
   * What a share of {@code tools} takes to another computer when it gives a copy (docs/teams.md §8): what goes
   * sealed and what stays here, by connection, in words without values, and the digest to share with. Nothing is
   * shared and nothing leaves this computer.
   */
  @PostMapping("/api/teams/shares/transfers")
  Shares.TransferPlan transfers(@RequestBody Planned r) {
    if (r == null || r.endpoint() == null || r.tools() == null || r.tools().size() > 1000) {
      throw ProblemException.unprocessable("Nothing to share", "Choose an endpoint and its tools.", "/tools");
    }
    return shares.transferPlan(r.endpoint(), r.tools());
  }

  @GetMapping("/api/teams/shares/{share}/requests")
  List<Shares.Request> requests(@PathVariable String share) {
    return shares.requests(share);
  }

  /** The invitations of the shares offered from this computer that wait for their people, read from GateRook Teams. */
  @GetMapping("/api/teams/shares/invitations")
  List<Shares.Invitation> invitations() {
    return shares.invitations();
  }

  /** Withdraws an invitation to a share that waits: it narrows who may ask, so it applies at once. */
  @DeleteMapping("/api/teams/shares/{share}/invitations/{invitation}")
  ResponseEntity<Void> withdraw(@PathVariable String share, @PathVariable String invitation) {
    shares.withdraw(share, invitation);
    return ResponseEntity.noContent().build();
  }

  /** Electron main: what an action will do, in the core's own words, for the system's verification prompt. */
  @PostMapping("/internal/teams/actions/description")
  TeamActions.Described describe(@RequestBody TeamActions.Action action) {
    return actions.describe(action);
  }

  /** Electron main, after the person verified themself to the operating system. */
  @PostMapping("/internal/teams/actions")
  Object run(@RequestBody Confirmed r) {
    if (r == null) {
      throw ProblemException.unprocessable("Unknown action", "GateRook doesn't know this action.", null);
    }
    return actions.run(r.action(), r.confirmed());
  }

  /**
   * The page makes a share stricter by itself: the host approves calls again, people ask before each use, new tools
   * wait for a confirmation. Anything looser is main's ({@code share-settings}).
   */
  @PatchMapping("/api/teams/shares/{share}")
  Shares.Share stricter(@PathVariable String share, @RequestBody Stricter r) {
    if (r == null || (r.approvals() == null && r.access() == null && r.updates() == null)) {
      throw ProblemException.unprocessable("Nothing to change", "Choose a setting to change.", null);
    }
    if ((r.approvals() != null && !r.approvals().equals("host")) || (r.access() != null && !r.access().equals("ask"))
        || (r.updates() != null && !r.updates().equals("confirm"))) {
      throw ProblemException.unprocessable("Confirm in the desktop app", "Loosening a share needs your confirmation "
          + "in the GateRook desktop app.", null);
    }
    return shares.update(share, r.approvals(), r.access(), r.updates());
  }

  /**
   * The page makes a share's tools stricter by itself: a tool no longer shared, or one that runs less freely. Anything
   * wider is main's ({@code share-tools}).
   */
  @PatchMapping("/api/teams/shares/{share}/tools")
  Shares.Share stricterTools(@PathVariable String share, @RequestBody Tools r) {
    return shares.narrowTools(share, r == null ? null : r.tools());
  }

  @PostMapping("/api/teams/requests/{request}/denial")
  ResponseEntity<Void> deny(@PathVariable String request) {
    shares.deny(request);
    return ResponseEntity.noContent().build();
  }

  /** The page pauses a share; resuming gives access back, so that is main's ({@code resume-share}). */
  @PostMapping("/api/teams/shares/{share}/pause")
  Shares.Share pause(@PathVariable String share) {
    return shares.pause(share);
  }

  @PostMapping("/api/teams/shares/{share}/revocation")
  ResponseEntity<Void> revoke(@PathVariable String share) {
    shares.revoke(share);
    return ResponseEntity.noContent().build();
  }

  @PostMapping("/api/teams/grants/{grant}/revocation")
  ResponseEntity<Void> revokeGrant(@PathVariable String grant) {
    shares.revokeGrant(grant);
    return ResponseEntity.noContent().build();
  }

  /** Declines a teammate's request to use an "ask me each time" share now, or closes access that is open. */
  @DeleteMapping("/api/teams/grants/{grant}/window")
  Shares.Grant closeWindow(@PathVariable String grant) {
    return shares.closeWindow(grant);
  }

  /** Teammates waiting for the host to open access through this computer. */
  @GetMapping("/api/teams/window-requests")
  List<Shares.WindowRequest> windowRequests() {
    return shares.windowRequests();
  }
}
