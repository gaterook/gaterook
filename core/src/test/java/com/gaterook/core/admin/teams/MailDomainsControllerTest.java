package com.gaterook.core.admin.teams;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

class MailDomainsControllerTest {

  @Test
  void answersTheSharedListAndWhatCanSignIn() {
    MailDomainsController.Domains domains = new MailDomainsController().domains();
    assertThat(domains.publicDomains()).contains("gmail.com", "outlook.com", "icloud.com").isSorted()
        .doesNotContain("acme.example");
    assertThat(domains.signInVouches()).containsExactly("gmail.com");
  }
}
