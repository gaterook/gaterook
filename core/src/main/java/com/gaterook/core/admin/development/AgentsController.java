package com.gaterook.core.admin.development;

import com.gaterook.core.development.DevelopmentAgents;
import java.util.List;
import java.util.Set;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/**
 * The coding agents of Development › Agents: which are installed, their accounts (add, rename, make default, remove)
 * and signing an account in. Requests name an agent or an account by id and carry a name and a version at most; the
 * folders and commands are the core's.
 */
@RestController
@RegisterReflectionForBinding({DevelopmentAgents.AgentView.class, DevelopmentAgents.AccountView.class,
    AgentsController.SignIn.class, DevelopmentAgents.ModelList.class})
class AgentsController {

  /** {@code POST …/sign-in}: the job to follow with {@code GET /api/development/jobs/{jobId}}. */
  record SignIn(String jobId) {}

  private final DevelopmentAgents agents;

  AgentsController(DevelopmentAgents agents) {
    this.agents = agents;
  }

  @GetMapping("/api/development/agents")
  List<DevelopmentAgents.AgentView> list() {
    return agents.agents();
  }

  /** Looks for the programs again (the person installed one in a terminal). */
  @PostMapping("/api/development/agents/scan")
  List<DevelopmentAgents.AgentView> scan() {
    return agents.scan();
  }

  /** {@code {name}}: the account's folder is made by the core, from the name. */
  @PostMapping("/api/development/agents/{agent}/accounts")
  ResponseEntity<DevelopmentAgents.AccountView> add(@PathVariable String agent, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("name"));
    return ResponseEntity.status(HttpStatus.CREATED).body(agents.addAccount(agent, StrictBody.text(b, "name")));
  }

  /** {@code {name, version}}: the version the person loaded; another one is a 409. */
  @PatchMapping("/api/development/agents/accounts/{id}")
  DevelopmentAgents.AccountView rename(@PathVariable String id, @RequestBody JsonNode body) {
    JsonNode b = StrictBody.object(body, Set.of("name", "version"));
    return agents.renameAccount(id, StrictBody.text(b, "name"), StrictBody.number(b, "version"));
  }

  @DeleteMapping("/api/development/agents/accounts/{id}")
  ResponseEntity<Void> remove(@PathVariable String id, @RequestParam long version) {
    agents.removeAccount(id, version);
    return ResponseEntity.noContent().build();
  }

  @GetMapping("/api/development/agents/accounts/{id}/models")
  DevelopmentAgents.ModelList models(@PathVariable String id, @RequestParam(required = false) String model,
      @RequestParam(defaultValue = "false") boolean refresh) {
    return agents.models(id, model, refresh);
  }

  @PostMapping("/api/development/agents/accounts/{id}/default")
  DevelopmentAgents.AccountView makeDefault(@PathVariable String id) {
    return agents.makeDefault(id);
  }

  @PostMapping("/api/development/agents/accounts/{id}/sign-in")
  ResponseEntity<SignIn> signIn(@PathVariable String id) {
    return ResponseEntity.status(HttpStatus.ACCEPTED).body(new SignIn(agents.signIn(id)));
  }
}
