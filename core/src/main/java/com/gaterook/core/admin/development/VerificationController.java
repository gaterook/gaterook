package com.gaterook.core.admin.development;

import com.gaterook.core.development.VerificationEvidence;
import java.util.Set;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/** Only the signed desktop admin API can authorize or revoke a run-scoped execution. */
@RestController
@RegisterReflectionForBinding({VerificationEvidence.Check.class, VerificationEvidence.Check[].class,
    VerificationEvidence.Repository.class, VerificationEvidence.View.class})
final class VerificationController {
  private static final String BASE = "/api/development/runs/{id}/verification";
  private final VerificationEvidence evidence;

  VerificationController(VerificationEvidence evidence) { this.evidence = evidence; }

  @GetMapping(BASE)
  VerificationEvidence.View view(@PathVariable String id) { return evidence.view(id); }

  @PostMapping(BASE + "/prepare")
  VerificationEvidence.Check prepare(@PathVariable String id, @RequestBody JsonNode body) {
    var b = StrictBody.object(body, Set.of("tree", "repository", "criterion", "recipe", "selector", "phase", "expectedFailure", "testFile"));
    return evidence.prepare(id, new VerificationEvidence.Request(StrictBody.text(b, "tree"),
        StrictBody.text(b, "repository"), StrictBody.text(b, "criterion"), StrictBody.text(b, "recipe"),
        StrictBody.text(b, "selector"), StrictBody.text(b, "phase"),
        b.has("expectedFailure") ? StrictBody.text(b, "expectedFailure") : "", b.has("testFile") ? StrictBody.text(b, "testFile") : ""));
  }

  @PostMapping(BASE + "/{check}/execute")
  VerificationEvidence.Check execute(@PathVariable String id, @PathVariable String check, @RequestBody JsonNode body) {
    var b = StrictBody.object(body, Set.of("tree", "background"));
    if (b.has("background") && !b.path("background").isBoolean()) {
      throw com.gaterook.core.platform.ProblemException.unprocessable("Background", "Use a boolean.", "/background");
    }
    return evidence.execute(id, check, StrictBody.text(b, "tree"), b.path("background").asBoolean(false));
  }

  @PostMapping(BASE + "/{check}/revoke")
  VerificationEvidence.Check revoke(@PathVariable String id, @PathVariable String check, @RequestBody JsonNode body) {
    StrictBody.object(body, Set.of());
    return evidence.revoke(id, check);
  }
}
