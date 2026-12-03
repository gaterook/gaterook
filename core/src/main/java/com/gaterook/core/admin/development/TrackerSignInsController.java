package com.gaterook.core.admin.development;

import com.gaterook.core.development.ConnectForm;
import com.gaterook.core.development.SignInView;
import com.gaterook.core.development.Trackers;
import java.util.Set;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/**
 * Connecting a tracker by signing in in the browser ({@code /api/development}): "Sign in with Atlassian" for Jira Cloud
 * and "Sign in with GitHub" for github.com. The renderer starts a sign-in and follows it by its id; Electron main asks
 * {@code /internal/development-sign-ins/{id}/authorization} for the page and opens it, so no page sees the state, the
 * code or a token. Requests carry only the fields they name.
 */
@RestController
@RegisterReflectionForBinding({SignInView.class, SignInView.Site.class, ConnectForm.SignIn.class,
    TrackerSignInsController.AuthorizationPage.class})
class TrackerSignInsController {

  /** The page holds the sign-in's state: a debug log of the answer shows none of it. */
  record AuthorizationPage(String url) {
    @Override
    public String toString() {
      return "AuthorizationPage[‹url›]";
    }
  }

  private final Trackers trackers;

  TrackerSignInsController(Trackers trackers) {
    this.trackers = trackers;
  }

  /** {@code {kind}}: starts a sign-in that connects a new tracker. */
  @PostMapping("/api/development/connections/sign-in")
  ResponseEntity<SignInView> start(@RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("kind"));
    return ResponseEntity.status(HttpStatus.CREATED).body(trackers.startSignIn(StrictBody.text(b, "kind")));
  }

  /** Signs a connection in again; the same account and site keep it. */
  @PostMapping("/api/development/connections/{id}/sign-in")
  ResponseEntity<SignInView> again(@PathVariable String id, @RequestBody(required = false) JsonNode body) {
    if (body != null) {
      StrictBody.object(body, Set.of());
    }
    return ResponseEntity.status(HttpStatus.CREATED).body(trackers.signInAgain(id));
  }

  @GetMapping("/api/development/sign-ins/{flowId}")
  SignInView signIn(@PathVariable String flowId) {
    return trackers.signIn(flowId);
  }

  /** {@code {cloudId}}: the Jira site to connect, one of those the sign-in listed. */
  @PostMapping("/api/development/sign-ins/{flowId}/site")
  SignInView chooseSite(@PathVariable String flowId, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("cloudId"));
    return trackers.chooseSite(flowId, StrictBody.text(b, "cloudId"));
  }

  @DeleteMapping("/api/development/sign-ins/{flowId}")
  ResponseEntity<Void> cancel(@PathVariable String flowId) {
    trackers.cancelSignIn(flowId);
    return ResponseEntity.noContent().build();
  }

  /** Electron main asks for the page to open; it checks the address again before opening it. */
  @GetMapping("/internal/development-sign-ins/{flowId}/authorization")
  AuthorizationPage authorizationPage(@PathVariable String flowId) {
    return new AuthorizationPage(trackers.signInPage(flowId));
  }
}
