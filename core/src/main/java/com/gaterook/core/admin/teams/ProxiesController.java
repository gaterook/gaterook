package com.gaterook.core.admin.teams;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.Proxies;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.List;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/**
 * Proxies of an organization (docs/teams.md §6): admins make members relays or serving proxies; a member accepts the
 * role for this computer only through Electron main ({@code /internal/**}), after verifying themself to the operating
 * system, since it lets the organization use their computer and network.
 */
@RestController
@RegisterReflectionForBinding({Proxies.Proxy.class, Proxies.Role.class, Proxies.Relayed.class,
    ProxiesController.Designation.class})
class ProxiesController {

  /** {@code roles}: {@code relay}, {@code serve} or both; {@code team} and {@code until} optional. */
  record Designation(List<String> roles, String team, String until) {}

  private final Proxies proxies;

  ProxiesController(Proxies proxies) {
    this.proxies = proxies;
  }

  @GetMapping("/api/orgs/{org}/proxies")
  List<Proxies.Proxy> list(@PathVariable String org) {
    return proxies.list(org);
  }

  @PutMapping("/api/orgs/{org}/proxies/{account}")
  ResponseEntity<Void> designate(@PathVariable String org, @PathVariable String account,
      @RequestBody Designation d) {
    Instant until = null;
    if (d != null && d.until() != null && !d.until().isBlank()) {
      try {
        until = Instant.parse(d.until());
      } catch (DateTimeParseException e) {
        throw ProblemException.unprocessable("Until when", "The end isn't a time.", "/until");
      }
    }
    proxies.designate(org, account, d == null ? null : d.roles(), d == null ? null : d.team(), until);
    return ResponseEntity.noContent().build();
  }

  @DeleteMapping("/api/orgs/{org}/proxies/{account}")
  ResponseEntity<Void> withdraw(@PathVariable String org, @PathVariable String account) {
    proxies.withdraw(org, account);
    return ResponseEntity.noContent().build();
  }

  /** Electron main, after Touch ID or its own confirmation. */
  @PostMapping("/internal/teams/orgs/{org}/proxy-acceptance")
  Proxies.Role accept(@PathVariable String org) {
    return proxies.accept(org);
  }

  @GetMapping("/api/teams/proxy-roles")
  List<Proxies.Role> roles() {
    return proxies.roles();
  }

  @PostMapping("/api/teams/proxy-roles/{org}/stop")
  ResponseEntity<Void> stop(@PathVariable String org) {
    proxies.stop(org);
    return ResponseEntity.noContent().build();
  }

  @GetMapping("/api/teams/relays")
  List<Proxies.Relayed> relayed() {
    return proxies.relayed();
  }
}
