package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

/** The name a sign-in shows is one line of the account's name, and never an email address. */
class SignInViewTest {

  private static String shown(String name) {
    return new SignInView("dsi_1", "jira", "done", null, null, null, name).accountName();
  }

  @Test
  void theAccountsNameIsOneLineAndNeverAnEmailAddress() {
    assertThat(shown("Ada Lovelace")).isEqualTo("Ada Lovelace");
    assertThat(shown(" Ada\u0007\nLovelace ")).isEqualTo("Ada Lovelace");
    assertThat(shown("x".repeat(300))).hasSize(128);
    assertThat(shown("ada@example.test")).isNull();
    assertThat(shown("Ada Lovelace <ada@example.test>")).isNull();
    assertThat(shown(" ")).isNull();
    assertThat(shown(null)).isNull();
  }
}
