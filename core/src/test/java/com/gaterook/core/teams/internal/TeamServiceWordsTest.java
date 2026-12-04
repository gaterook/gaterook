package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

/**
 * A refusal of the Team Service in GateRook's own words (docs/teams.md §10): every code the service's API document
 * lists has words here, and nothing the service writes, title or detail, reaches the person.
 */
class TeamServiceWordsTest {

  /** The stable codes at the top of the Team Service's API document, in its order. */
  private static final String[] LISTED = {
      "invalid-request", "unauthorized", "invalid-token", "invalid-dpop-proof", "use-dpop-nonce", "session-revoked",
      "session-expired", "revalidation-required", "forbidden", "not-found", "conflict", "gone", "rate-limited",
      "too-large", "unsupported-media-type", "method-not-allowed", "precondition-required", "precondition-failed",
      "unavailable", "internal-error", "malformed", "bad-signature", "bad-nonce", "stale", "wrong-issuer",
      "wrong-audience", "unknown-key", "wrong-type", "wrong-context", "unknown-device", "not-allowed", "unsupported",
      "bad-challenge", "wrong-scope", "wrong-request", "wrong-recipient", "wrong-account", "wrong-device",
      "replayed", "not-a-member", "not-admitted", "not-allowed-to-invite", "not-origin-device",
      "invitation-mismatch", "policy-forbids", "invalid-policy", "looser-than-org", "member-limit", "device-revoked",
      "guest-not-supported", "no-organization", "not-signed-in-to-source", "reconfirmation-required",
      "stale-sequence", "stale-version", "stale-offer", "wrong-mode", "not-opted-in", "not-a-proxy", "not-a-relay",
      "relay-offline", "organization-changed", "device-limit", "too-many-invitees", "host-required",
      "admin-required", "op-required", "signer-not-allowed", "wrong-org", "expired", "overtaken",
      "proposal-required", "proposal-limit", "signed-already", "exists", "unknown-account", "unknown-certificate",
      "address-mismatch", "organization-mismatch", "invitation-not-accepted", "request-not-pending",
      "offer-mismatch", "not-a-team-member", "leave-organizations-first", "root-device", "members-behind",
      "update-required", "email-code-not-offered", "wrong-code", "code-expired", "email-code-account"
  };

  /** What a service could write: none of it may show. */
  private static final String TITLE = "SERVICE-TITLE";
  private static final String DETAIL = "SERVICE-DETAIL dave@partner.example is not an address of the company's "
      + "domains or tenants";

  @Test
  void everyCodeTheServiceListsHasWordsOfItsOwn() {
    for (String code : LISTED) {
      assertThat(TeamServiceWords.worded(code)).as(code).isTrue();
      for (int status : new int[] {400, 403, 404, 409, 422, 429, 503}) {
        TeamServiceWords.Words w = TeamServiceWords.of(new TeamServiceClient.Failure(status, code, TITLE, DETAIL));
        assertThat(w.title()).as(code).isNotBlank().doesNotContain("SERVICE");
        assertThat(w.detail()).as(code).isNotBlank().doesNotContain("SERVICE").doesNotContain("partner.example")
            .doesNotContainIgnoringCase("null").endsWith(".");
      }
    }
  }

  @Test
  void anUnknownCodeIsSaidWithTheCodeAndNothingElse() {
    TeamServiceWords.Words w = TeamServiceWords.of(new TeamServiceClient.Failure(409, "something-new", TITLE, DETAIL));
    assertThat(w.title()).isEqualTo("Refused by the team service");
    assertThat(w.detail()).isEqualTo("GateRook's team service refused this (something-new).");
    // A code that isn't one is left out.
    assertThat(TeamServiceWords.of(new TeamServiceClient.Failure(409, "<b>Odd</b>", TITLE, DETAIL)).detail())
        .isEqualTo("GateRook's team service refused this.");
    // An answer that names no code at all is read by its status.
    assertThat(TeamServiceWords.of(new TeamServiceClient.Failure(401, "", TITLE, DETAIL)).title())
        .isEqualTo("Signed out");
    assertThat(TeamServiceWords.of(new TeamServiceClient.Failure(500, "", TITLE, "<html>Bad gateway</html>"))
        .detail()).isEqualTo("GateRook's team service refused this.");
  }

  @Test
  void aServiceThatDoesntAnswerIsSaidWithoutTheExceptionOrTheAddress() {
    TeamServiceWords.Words w = TeamServiceWords.of(new TeamServiceClient.Failure(0, "unreachable",
        "Team Service unreachable", "GateRook couldn't reach 127.0.0.1: null"));
    assertThat(w.title()).isEqualTo("Team Service unreachable");
    assertThat(w.detail()).isEqualTo("The team service didn't answer. Check the connection and try again.");
  }

  @Test
  void whoACompanyAdmitsIsSaidAsWhatItsAdminCanChange() {
    assertThat(TeamServiceWords.of(new TeamServiceClient.Failure(422, "not-admitted", TITLE, DETAIL)).detail())
        .isEqualTo("This address isn't of the company's domains or tenants. Invite it as someone outside the "
            + "company, which an admin allows under Company settings › Membership › Edit (Allow external members).");
    assertThat(TeamServiceWords.of(new TeamServiceClient.Failure(422, "not-admitted", TITLE,
        "The company doesn't admit external members")).detail()).isEqualTo("This company doesn't allow people "
            + "outside its domains. An admin can turn on Allow external members under Company settings › Membership › Edit.");
  }
}
