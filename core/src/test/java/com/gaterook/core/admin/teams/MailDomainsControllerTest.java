package com.gaterook.core.admin.teams;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.teams.protocol.MailDomains;
import org.junit.jupiter.api.Test;

class MailDomainsControllerTest {

  @Test
  void answersTheSharedListAndWhatCanSignIn() {
    MailDomainsController.Domains domains = new MailDomainsController(() -> false).domains();
    assertThat(domains.publicDomains()).contains("gmail.com", "outlook.com", "icloud.com").isSorted()
        .doesNotContain("acme.example");
    assertThat(domains.signInVouches()).containsExactly("gmail.com");
  }

  /** A build that signs in by emailed code vouches for every public domain: Invite people refuses none of them. */
  @Test
  void withTheEmailedCodeEveryPublicDomainCanSignIn() {
    MailDomainsController.Domains domains = new MailDomainsController(() -> true).domains();
    assertThat(domains.signInVouches()).isEqualTo(MailDomains.publicDomains()).contains("outlook.com", "gmail.com")
        .isSorted();
  }
}
