package com.gaterook.core.admin.teams;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.Shares;
import com.gaterook.core.teams.TeamActions;
import java.time.Duration;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.List;
import java.util.Map;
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
 * request, accepting a proxy role, changing who approves a share's calls or when people connect, sharing more tools.
 * Main asks for the action's description, shows it in the operating system's verification prompt, and runs it only
 * after the person verified themself; the page can't reach {@code /internal/**}. The page itself may only narrow:
 * deny, pause, revoke, close a window.
 */
@RestController
@RegisterReflectionForBinding({Shares.Share.class, Shares.Grant.class, Shares.Request.class, Shares.Invitee.class,
    Shares.Offered.class, Shares.WindowRequest.class, TeamActions.Action.class, SharesController.NewShare.class,
    SharesController.Pause.class, SharesController.Window.class, SharesController.Confirmed.class,
    SharesController.Stricter.class, TeamActions.Described.class})
class SharesController {

  /** {@code access}: {@code anytime} or {@code ask}; {@code approvals}: {@code host} or {@code recipient}. */
  record NewShare(String endpoint, String org, String team, String title, String mode, List<Shares.Invitee> invitees,
      List<Shares.Offered> tools, String access, String updates, String approvals, String expiresAt) {}

  record Pause(Boolean paused) {}

  /** {@code duration}: {@code 1h}, {@code 8h} or {@code forever}. */
  record Window(String duration) {}

  /** An action and what the person confirmed about it ({@link TeamActions.Described#confirmed}). */
  record Confirmed(TeamActions.Action action, String confirmed) {}

  /** Settings of a share the page may change by itself: only towards the stricter value. */
  record Stricter(String approvals, String access, String updates) {}

  private static final Map<String, Duration> WINDOWS = Map.of("1h", Duration.ofHours(1), "8h", Duration.ofHours(8));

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

  /** Offers an endpoint: nobody gets access before the person approves their request (through main). */
  @PostMapping("/api/teams/shares")
  ResponseEntity<Shares.Share> create(@RequestBody NewShare r) {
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
    return ResponseEntity.status(HttpStatus.CREATED).body(shares.create(r.endpoint(), r.org(), r.team(), r.title(),
        r.mode(), r.invitees(), r.tools(), r.access(), r.updates(), r.approvals(), expires));
  }

  @GetMapping("/api/teams/shares/{share}/requests")
  List<Shares.Request> requests(@PathVariable String share) {
    return shares.requests(share);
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

  @PostMapping("/api/teams/requests/{request}/denial")
  ResponseEntity<Void> deny(@PathVariable String request) {
    shares.deny(request);
    return ResponseEntity.noContent().build();
  }

  /** Pause and resume are the page's: resuming restores only what the person approved before. */
  @PostMapping("/api/teams/shares/{share}/pause")
  Shares.Share pause(@PathVariable String share, @RequestBody(required = false) Pause r) {
    return shares.pause(share, r == null || !Boolean.FALSE.equals(r.paused()));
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

  /** The host answers a teammate who asked to use an "ask me each time" share. */
  @PostMapping("/api/teams/grants/{grant}/window")
  Shares.Grant allowWindow(@PathVariable String grant, @RequestBody Window r) {
    String d = r == null || r.duration() == null ? "" : r.duration();
    if (!d.equals("forever") && !WINDOWS.containsKey(d)) {
      throw ProblemException.unprocessable("How long", "Allow access for 1 hour, 8 hours or until you revoke it.",
          "/duration");
    }
    return shares.allowWindow(grant, d.equals("forever") ? null : WINDOWS.get(d));
  }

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
