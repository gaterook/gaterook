package com.gaterook.core.admin.teams;

import com.gaterook.core.teams.TeamInbox;
import com.gaterook.core.teams.Teams;
import java.util.List;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/**
 * Team features (docs/teams.md §3, §13): the signed-in account, signing in with Google or Microsoft in the
 * person's browser or with a code GateRook emails to a personal address, signing out, and the account's devices.
 * Companies, groups and their teams are in {@link OrganizationsController}. The renderer starts a sign-in and names
 * it by its id; Electron main asks {@code /internal/team-sign-ins/{id}/authorization} for the page and opens it. A
 * sign-in by emailed code has no page: the person types the code here, and it goes to the Team Service once.
 */
@RestController
@RegisterReflectionForBinding({Teams.Status.class, Teams.Account.class, Teams.ThisDevice.class, Teams.SignIn.class,
    Teams.Device.class, Teams.AdminOf.class, Teams.Removed.class, TeamInbox.Inbox.class, TeamInbox.Accepted.class,
    TeamInbox.ProxyAsk.class,
    com.gaterook.core.teams.ReceivedShares.Offer.class,
    TeamsController.StartSignIn.class, TeamsController.SignOut.class, TeamsController.AuthorizationPage.class,
    TeamsController.Code.class})
class TeamsController {

  /**
   * {@code account}: {@code same} keeps this computer's key for the account it serves, {@code new} makes one;
   * {@code address}: where an emailed code goes ({@code provider} {@code email}).
   */
  record StartSignIn(String provider, String account, String address) {}

  /** The code the person typed, as they typed it. */
  record Code(String code) {}

  record SignOut(Boolean removeDevice) {}

  record AuthorizationPage(String url) {}

  private final Teams teams;
  private final TeamInbox inbox;

  TeamsController(Teams teams, TeamInbox inbox) {
    this.teams = teams;
    this.inbox = inbox;
  }

  /** What waits for the person's decision; {@code fresh} reads the Team Service again. */
  @GetMapping("/api/teams/inbox")
  TeamInbox.Inbox inbox(@RequestParam(required = false) boolean fresh) {
    return inbox.inbox(fresh);
  }

  @GetMapping("/api/teams/status")
  Teams.Status status() {
    return teams.status();
  }

  @PostMapping("/api/teams/sign-ins")
  ResponseEntity<Teams.SignIn> startSignIn(@RequestBody StartSignIn request) {
    boolean same = request != null && "same".equals(request.account());
    if (request != null && "email".equals(request.provider())) {
      return ResponseEntity.status(HttpStatus.CREATED).body(teams.startEmailSignIn(request.address(), same));
    }
    return ResponseEntity.status(HttpStatus.CREATED).body(teams.startSignIn(request == null ? null
        : request.provider(), same));
  }

  /** The emailed code of sign-in {@code id}, as the person typed it: sent to the Team Service once, kept nowhere. */
  @PostMapping("/api/teams/sign-ins/{id}/code")
  Teams.SignIn code(@PathVariable String id, @RequestBody Code request) {
    return teams.submitCode(id, request == null ? null : request.code());
  }

  /** Another emailed code for sign-in {@code id}; the earlier one stops working. */
  @PostMapping("/api/teams/sign-ins/{id}/resend")
  Teams.SignIn resend(@PathVariable String id) {
    return teams.resendCode(id);
  }

  /**
   * Starts confirming who the signed-in person is again (docs/teams.md §4): a confirmation in the browser, like a
   * sign-in, named by its id; Electron main opens its page.
   */
  @PostMapping("/api/teams/reconfirmations")
  ResponseEntity<Teams.SignIn> reconfirm() {
    return ResponseEntity.status(HttpStatus.CREATED).body(teams.reconfirm());
  }

  @GetMapping("/api/teams/sign-ins/{id}")
  Teams.SignIn signIn(@PathVariable String id) {
    return teams.signIn(id);
  }

  @DeleteMapping("/api/teams/sign-ins/{id}")
  ResponseEntity<Void> cancelSignIn(@PathVariable String id) {
    teams.cancelSignIn(id);
    return ResponseEntity.noContent().build();
  }

  /** Electron main asks for the page to open; it checks the address again before opening it. */
  @GetMapping("/internal/team-sign-ins/{id}/authorization")
  AuthorizationPage authorizationPage(@PathVariable String id) {
    return new AuthorizationPage(teams.signInPage(id));
  }

  @PostMapping("/api/teams/sign-out")
  ResponseEntity<Void> signOut(@RequestBody(required = false) SignOut request) {
    teams.signOut(request != null && Boolean.TRUE.equals(request.removeDevice()));
    return ResponseEntity.noContent().build();
  }

  @GetMapping("/api/teams/devices")
  List<Teams.Device> devices() {
    return teams.devices();
  }

  /** Removes another computer of the signed-in account; this one is removed with sign-out. */
  @DeleteMapping("/api/teams/devices/{id}")
  Teams.Removed removeDevice(@PathVariable String id) {
    return teams.removeDevice(id);
  }
}
