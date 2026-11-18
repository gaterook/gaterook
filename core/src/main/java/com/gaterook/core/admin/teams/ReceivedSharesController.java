package com.gaterook.core.admin.teams;

import com.gaterook.core.teams.ReceivedShares;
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
import org.springframework.web.bind.annotation.RestController;

/**
 * The recipient's side of sharing (docs/teams.md §6, §7, §13): the shares offered to the signed-in person, accepting
 * and declining them, and what this computer asked for and received. Accepting starts a confirmation in the person's
 * browser, named by its id like a sign-in: Electron main opens its page.
 */
@RestController
@RegisterReflectionForBinding({ReceivedShares.Offer.class, ReceivedShares.Received.class, Teams.SignIn.class,
    ReceivedSharesController.Accept.class})
class ReceivedSharesController {

  /** What the person was shown of the offer: the host's device and the offer's hash. */
  record Accept(String device, String offer) {}

  private final ReceivedShares received;

  ReceivedSharesController(ReceivedShares received) {
    this.received = received;
  }

  @GetMapping("/api/teams/offers")
  List<ReceivedShares.Offer> offers() {
    return received.offers();
  }

  @PostMapping("/api/teams/invitations/{invitation}/acceptance")
  ResponseEntity<Teams.SignIn> accept(@PathVariable String invitation, @RequestBody(required = false) Accept body) {
    return ResponseEntity.status(HttpStatus.CREATED).body(received.accept(invitation,
        body == null ? null : body.device(), body == null ? null : body.offer()));
  }

  @PostMapping("/api/teams/invitations/{invitation}/decline")
  ResponseEntity<Void> decline(@PathVariable String invitation) {
    received.decline(invitation);
    return ResponseEntity.noContent().build();
  }

  @GetMapping("/api/teams/received")
  List<ReceivedShares.Received> received() {
    return received.list();
  }

  /**
   * Takes back a request that waits, forgets one that ended, removes a share that is live (the host is told), or
   * forgets one that has ended.
   */
  @DeleteMapping("/api/teams/received/{id}")
  ResponseEntity<Void> remove(@PathVariable String id) {
    if (id != null && id.startsWith("req_")) {
      received.dismiss(id);
    } else if (received.list().stream().anyMatch(r -> r.id().equals(id) && (r.state().equals("ready")
        || r.state().equals("added")))) {
      received.remove(id);
    } else {
      received.forget(id);
    }
    return ResponseEntity.noContent().build();
  }
}
