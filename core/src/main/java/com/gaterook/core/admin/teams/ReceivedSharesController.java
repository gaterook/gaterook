package com.gaterook.core.admin.teams;

import com.gaterook.core.teams.ReceivedShares;
import com.gaterook.core.teams.Teams;
import com.gaterook.core.teams.TeamCopy;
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
    ReceivedShares.Added.class, ReceivedSharesController.Accept.class, ReceivedSharesController.Use.class,
    ReceivedSharesController.AddCopy.class, TeamCopy.State.class, TeamCopy.Added.class})
class ReceivedSharesController {

  /** What the person was shown of the offer: the host's device, the offer's hash and the host's certificate. */
  record Accept(String device, String offer, String certificate, boolean useSession) {}

  /** The endpoint to add a received share's tools to, and the prefix its tools get ({@code null}: from its title). */
  record Use(String endpoint, String prefix) {}

  /**
   * The name of the endpoint a copy makes ({@code null}: the one its package suggests), and the version and hash of
   * the package the person was shown.
   */
  record AddCopy(String endpoint, Long version, String hash) {}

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
        body == null ? null : body.device(), body == null ? null : body.offer(), body == null ? null : body.certificate(),
        body != null && body.useSession()));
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

  @GetMapping("/api/teams/received/connections/{name}/health")
  java.util.Map<String, String> serviceHealth(@PathVariable String name) {
    return received.serviceHealth(name);
  }

  /** Adds the tools of a received share to one of this computer's endpoints. */
  @PostMapping("/api/teams/received/{grant}/endpoints")
  ReceivedShares.Added use(@PathVariable String grant, @RequestBody(required = false) Use body) {
    return received.use(grant, body == null ? null : body.endpoint(), body == null ? null : body.prefix());
  }

  /** What adding a received copy brings (docs/teams.md §8): endpoint, connections, reach, tools; no settings. */
  @GetMapping("/api/teams/received/{grant}/copy")
  tools.jackson.databind.node.ObjectNode copy(@PathVariable String grant) {
    return received.copyPreview(grant);
  }

  /** Adds a received copy: its endpoint and connections, with their secrets, which only the copy changes. */
  @PostMapping("/api/teams/received/{grant}/copy")
  TeamCopy.Added addCopy(@PathVariable String grant, @RequestBody(required = false) AddCopy body) {
    return received.addCopy(grant, body == null ? null : body.endpoint(),
        body == null || body.version() == null ? -1 : body.version(), body == null ? null : body.hash());
  }

  /** Applies the later version of a received copy that waits for the person's review, as the person was shown it. */
  @PostMapping("/api/teams/received/{grant}/copy/update")
  TeamCopy.Added updateCopy(@PathVariable String grant, @RequestBody(required = false) AddCopy body) {
    return received.updateCopy(grant, body == null || body.version() == null ? -1 : body.version(),
        body == null ? null : body.hash());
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
        || r.state().equals("added") || r.state().equals("delivering")))) {
      received.remove(id);
    } else {
      received.forget(id);
    }
    return ResponseEntity.noContent().build();
  }
}
