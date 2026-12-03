package com.gaterook.core.admin.development;

import com.gaterook.core.development.DevelopmentAgents;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** Jobs of the Development tab (a sign-in, an installer): their state and masked output, and cancel. */
@RestController
@RegisterReflectionForBinding({DevelopmentAgents.JobView.class, DevelopmentAgents.LineView.class})
class JobsController {

  private final DevelopmentAgents agents;

  JobsController(DevelopmentAgents agents) {
    this.agents = agents;
  }

  /** The lines with a sequence number above {@code after}; ask again with the {@code last} of the answer. */
  @GetMapping("/api/development/jobs/{id}")
  DevelopmentAgents.JobView get(@PathVariable String id, @RequestParam(defaultValue = "0") long after) {
    return agents.job(id, after);
  }

  @PostMapping("/api/development/jobs/{id}/cancel")
  ResponseEntity<Void> cancel(@PathVariable String id) {
    agents.cancelJob(id);
    return ResponseEntity.accepted().build();
  }
}
