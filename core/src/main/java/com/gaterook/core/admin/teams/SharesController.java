package com.gaterook.core.admin.teams;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.Shares;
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
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/**
 * Sharing endpoints with teammates (docs/teams.md §6–§9), the source's side: offering an endpoint, the requests to
 * it as this home verified them, pausing, revoking, and access windows of "ask me each time" shares. Approving a
 * request is Electron main's alone ({@code /internal/**}), after the person verified themself to the operating system.
 */
@RestController
@RegisterReflectionForBinding({Shares.Share.class, Shares.Grant.class, Shares.Request.class, Shares.Invitee.class,
    Shares.Offered.class, Shares.WindowRequest.class, SharesController.NewShare.class, SharesController.Pause.class,
    SharesController.Window.class})
class SharesController {

  /** {@code mode}: {@code remote} or {@code copy}; {@code access}: {@code anytime} or {@code ask}. */
  record NewShare(String endpoint, String org, String team, String title, String mode, List<Shares.Invitee> invitees,
      List<Shares.Offered> tools, String access, String updates, String expiresAt) {}

  record Pause(Boolean paused) {}

  /** {@code duration}: {@code 1h}, {@code 8h} or {@code forever}. */
  record Window(String duration) {}

  private static final Map<String, Duration> WINDOWS = Map.of("1h", Duration.ofHours(1), "8h", Duration.ofHours(8));

  private final Shares shares;

  SharesController(Shares shares) {
    this.shares = shares;
  }

  @GetMapping("/api/teams/shares")
  List<Shares.Share> list() {
    return shares.list();
  }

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
        r.mode(), r.invitees(), r.tools(), r.access(), r.updates(), expires));
  }

  @GetMapping("/api/teams/shares/{share}/requests")
  List<Shares.Request> requests(@PathVariable String share) {
    return shares.requests(share);
  }

  /** Electron main, after Touch ID or its own confirmation; the renderer can't reach {@code /internal/**}. */
  @PostMapping("/internal/teams/shares/{share}/requests/{request}/approval")
  Shares.Grant approve(@PathVariable String share, @PathVariable String request) {
    return shares.approve(share, request);
  }

  @PostMapping("/api/teams/requests/{request}/denial")
  ResponseEntity<Void> deny(@PathVariable String request) {
    shares.deny(request);
    return ResponseEntity.noContent().build();
  }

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
