package com.gaterook.core.admin.teams;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.teams.internal.TeamsConfig;
import com.gaterook.teams.protocol.MailDomains;
import org.junit.jupiter.api.Test;

class MailDomainsControllerTest {

  private static TeamsConfig config(String emailKeys) {
    return new TeamsConfig("https://teams.gaterook.com", "", "", "", false, "", "", "", "", "", "", "",
        TeamsConfig.ICE_HOSTS, emailKeys);
  }

  @Test
  void answersTheSharedListAndWhatCanSignIn() {
    MailDomainsController.Domains domains = new MailDomainsController(config("")).domains();
    assertThat(domains.publicDomains()).contains("gmail.com", "outlook.com", "icloud.com").isSorted()
        .doesNotContain("acme.example");
    assertThat(domains.signInVouches()).containsExactly("gmail.com");
  }

  /** A build that signs in by emailed code vouches for every public domain: Invite people refuses none of them. */
  @Test
  void withTheEmailedCodeEveryPublicDomainCanSignIn() {
    MailDomainsController.Domains domains = new MailDomainsController(config("some-pinned-key")).domains();
    assertThat(domains.signInVouches()).isEqualTo(MailDomains.publicDomains()).contains("outlook.com", "gmail.com")
        .isSorted();
  }
}
