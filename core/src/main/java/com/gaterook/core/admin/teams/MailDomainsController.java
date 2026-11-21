package com.gaterook.core.admin.teams;

import com.gaterook.teams.protocol.MailDomains;
import java.util.List;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * GateRook's list of public mail domains for the pages (docs/teams.md §3), so they read the list the core and the Team
 * Service use instead of keeping a copy: Invite people treats an address at such a domain as a personal one, and
 * refuses one no sign-in vouches for yet.
 */
@RestController
@RegisterReflectionForBinding(MailDomainsController.Domains.class)
class MailDomainsController {

  /**
   * @param publicDomains every public mail domain
   * @param signInVouches those of them whose addresses a sign-in GateRook accepts vouches for
   */
  record Domains(List<String> publicDomains, List<String> signInVouches) {}

  @GetMapping("/api/teams/mail-domains")
  Domains domains() {
    return new Domains(MailDomains.publicDomains(), MailDomains.signInVouchedDomains());
  }
}
