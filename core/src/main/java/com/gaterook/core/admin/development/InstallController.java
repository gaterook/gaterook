package com.gaterook.core.admin.development;

import com.gaterook.core.development.DevelopmentAgents;
import com.gaterook.core.platform.ProblemException;
import java.util.Set;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/**
 * Installing or updating an agent's program. The plan names what would run and its SHA-256; the install takes the agent,
 * one of the two method ids and that SHA-256 and nothing else: a URL, a program or an argument in the request is a 422.
 */
@RestController
@RegisterReflectionForBinding({DevelopmentAgents.InstallPlanView.class, InstallController.Started.class})
class InstallController {

  /** {@code POST …/install}: the job to follow. */
  record Started(String jobId) {}

  private final DevelopmentAgents agents;

  InstallController(DevelopmentAgents agents) {
    this.agents = agents;
  }

  @GetMapping("/api/development/agents/{agent}/install/plan")
  DevelopmentAgents.InstallPlanView plan(@PathVariable String agent, @RequestParam String method) {
    return agents.installPlan(agent, method);
  }

  @PostMapping("/api/development/agents/{agent}/install")
  ResponseEntity<Started> install(@PathVariable String agent, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("methodId", "confirmDigest"));
    String digest = StrictBody.text(b, "confirmDigest");
    if (!digest.matches("[0-9a-fA-F]{64}")) {
      throw ProblemException.unprocessable("Fingerprint", "confirmDigest is the 64 hex digits of the plan.",
          "/confirmDigest");
    }
    return ResponseEntity.status(HttpStatus.ACCEPTED)
        .body(new Started(agents.install(agent, StrictBody.text(b, "methodId"), digest)));
  }
}
