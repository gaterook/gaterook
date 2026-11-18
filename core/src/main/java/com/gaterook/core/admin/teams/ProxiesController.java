package com.gaterook.core.admin.teams;

import com.gaterook.core.teams.Proxies;
import java.util.List;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * Hosts and relays of an organization (docs/teams.md §6): admins make one computer of a member a host, a relay or
 * both. Making someone a host, and accepting the role on the computer it names, give access, so both are Electron
 * main's alone ({@code /internal/teams/actions}, kinds {@code org-host} and {@code accept-host}). The page reads the
 * roles and ends them.
 */
@RestController
@RegisterReflectionForBinding({Proxies.Proxy.class, Proxies.Role.class, Proxies.Relayed.class,
    Proxies.Computer.class})
class ProxiesController {

  private final Proxies proxies;

  ProxiesController(Proxies proxies) {
    this.proxies = proxies;
  }

  @GetMapping("/api/orgs/{org}/proxies")
  List<Proxies.Proxy> list(@PathVariable String org) {
    return proxies.list(org);
  }

  /** A member's computers, for the admin who chooses which one takes a role. */
  @GetMapping("/api/orgs/{org}/members/{member}/computers")
  List<Proxies.Computer> computers(@PathVariable String org, @PathVariable String member) {
    return proxies.computers(org, member);
  }

  @DeleteMapping("/api/orgs/{org}/proxies/{member}")
  ResponseEntity<Void> withdraw(@PathVariable String org, @PathVariable String member) {
    proxies.withdraw(org, member);
    return ResponseEntity.noContent().build();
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
