package com.gaterook.teams.protocol;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

class MailDomainsTest {

  @Test
  void knowsPublicDomainsInAnyCaseAndNothingElse() {
    assertThat(MailDomains.isPublic("gmail.com")).isTrue();
    assertThat(MailDomains.isPublic("Outlook.COM")).isTrue();
    assertThat(MailDomains.isPublic("hotmail.com.")).isTrue();
    assertThat(MailDomains.isPublic(" icloud.com ")).isTrue();
    assertThat(MailDomains.isPublic("acme.example")).isFalse();
    assertThat(MailDomains.isPublic("gmail.com.acme.example")).isFalse();
    assertThat(MailDomains.isPublic("mail.gmail.com")).isFalse();
    assertThat(MailDomains.isPublic("")).isFalse();
    assertThat(MailDomains.isPublic(".")).isFalse();
    assertThat(MailDomains.isPublic(null)).isFalse();
  }

  @Test
  void onlyGmailCanSignInOfThePublicDomains() {
    assertThat(MailDomains.signInVouchedDomains()).containsExactly("gmail.com");
    assertThat(MailDomains.signInVouches("GMAIL.com")).isTrue();
    assertThat(MailDomains.signInVouches("googlemail.com")).isFalse();
    assertThat(MailDomains.signInVouches("outlook.com")).isFalse();
    assertThat(MailDomains.signInVouches("acme.example")).isFalse();
    assertThat(MailDomains.signInVouches(null)).isFalse();
    assertThat(MailDomains.publicDomains()).containsAll(MailDomains.signInVouchedDomains());
  }

  @Test
  void listsEachDomainOnceSortedInCanonicalForm() {
    assertThat(MailDomains.publicDomains()).isSorted().doesNotHaveDuplicates()
        .allSatisfy(d -> assertThat(d).isEqualTo(d.toLowerCase(java.util.Locale.ROOT)).doesNotEndWith(".")
            .contains("."));
  }

  /**
   * The list says which public domains can sign in; the identity check decides it on its own. They must agree: a
   * Google account without a Workspace domain is verified exactly at the domains the list names.
   */
  @Test
  void agreesWithWhatTheGoogleSignInVerifies() {
    IdentityProvider google = new IdentityProvider.Google("client.apps.googleusercontent.com");
    for (String domain : MailDomains.publicDomains()) {
      ObjectNode claims = TeamsJson.MAPPER.createObjectNode();
      claims.put("iss", "https://accounts.google.com");
      claims.put("aud", "client.apps.googleusercontent.com");
      claims.put("sub", "1029384756");
      claims.put("email", "dana@" + domain);
      claims.put("email_verified", true);
      claims.put("iat", 1_790_000_000L);
      assertThat(google.identity(claims).emailVerified()).as(domain).isEqualTo(MailDomains.signInVouches(domain));
    }
  }
}
