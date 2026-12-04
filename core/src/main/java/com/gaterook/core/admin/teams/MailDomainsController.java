package com.gaterook.core.admin.teams;

import com.gaterook.core.teams.Teams;
import com.gaterook.teams.protocol.MailDomains;
import java.util.ArrayList;
import java.util.List;
import java.util.function.BooleanSupplier;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * GateRook's list of public mail domains for the pages (docs/teams.md §3), so they read the list the core and the Team
 * Service use instead of keeping a copy: Invite people treats an address at such a domain as a personal one, and
 * refuses one no sign-in vouches for yet. Where this build signs in by emailed code, every public domain is one a
 * sign-in vouches for: gmail.com by Google, the others by the code.
 */
@RestController
@RegisterReflectionForBinding(MailDomainsController.Domains.class)
class MailDomainsController {

  /**
   * @param publicDomains every public mail domain
   * @param signInVouches those of them whose addresses a sign-in this GateRook offers vouches for
   */
  record Domains(List<String> publicDomains, List<String> signInVouches) {}

  /** Whether this build signs in by emailed code. */
  private final BooleanSupplier emailCode;

  @Autowired
  MailDomainsController(Teams teams) {
    this(teams::emailCodeOffered);
  }

  MailDomainsController(BooleanSupplier emailCode) {
    this.emailCode = emailCode;
  }

  @GetMapping("/api/teams/mail-domains")
  Domains domains() {
    List<String> vouched = new ArrayList<>(MailDomains.signInVouchedDomains());
    if (emailCode.getAsBoolean()) {
      vouched.addAll(MailDomains.emailCodeDomains());
    }
    return new Domains(MailDomains.publicDomains(), vouched.stream().distinct().sorted().toList());
  }
}
