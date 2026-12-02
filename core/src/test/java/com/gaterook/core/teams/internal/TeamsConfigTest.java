package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

/**
 * Which STUN and TURN hosts the Team Service may name for a rendezvous (docs/teams.md §10), and the times a development
 * build may shorten.
 */
class TeamsConfigTest {

  private static TeamsConfig config(String url, String iceHosts) {
    return new TeamsConfig(url, "", "", "", false, "", "", "", "", "", "", "", iceHosts, "");
  }

  private static TeamsConfig timed(boolean test, String revalidateAhead, String lease) {
    return new TeamsConfig("https://teams.gaterook.com", "", "", "", test, "", "", "", "", "", revalidateAhead, lease,
        TeamsConfig.ICE_HOSTS, "");
  }

  @Test
  void aDevelopmentBuildMayShortenRevalidationAndLeasesAndNothingElseDoes() {
    TeamsConfig usual = timed(false, "PT1M", "PT2M");
    assertThat(usual.revalidateAhead()).as("ignored without the test provider").isEqualTo(TeamsConfig.REVALIDATE_AHEAD);
    assertThat(usual.testLease()).isEmpty();
    TeamsConfig dev = timed(true, "PT1M", "PT2M");
    assertThat(dev.revalidateAhead()).isEqualTo(java.time.Duration.ofMinutes(1));
    assertThat(dev.testLease()).contains(java.time.Duration.ofMinutes(2));
    // Leases and their checks follow a short lease; the usual times stay for anything else.
    assertThat(CopyLeases.every(dev, java.time.Duration.ofMinutes(15))).isEqualTo(java.time.Duration.ofSeconds(15));
    assertThat(CopyLeases.every(usual, java.time.Duration.ofMinutes(15))).isEqualTo(java.time.Duration.ofMinutes(15));
    assertThat(CopyLeases.every(timed(true, "", "PT10S"), java.time.Duration.ofMinutes(1)))
        .isEqualTo(java.time.Duration.ofSeconds(5));
    assertThat(timed(true, "", "").testLease()).isEmpty();
    org.assertj.core.api.Assertions.assertThatThrownBy(() -> timed(true, "", "two minutes"))
        .hasMessageContaining("gateway.teams.test.lease must be a duration like PT2M");
    org.assertj.core.api.Assertions.assertThatThrownBy(() -> timed(true, "PT0S", ""))
        .hasMessageContaining("longer than zero");
  }

  @Test
  void theServicesOwnHostAndTheHostsTheBuildNames() {
    TeamsConfig c = config("https://teams.gaterook.com", TeamsConfig.ICE_HOSTS);
    assertThat(c.iceHost("teams.gaterook.com")).isTrue();
    assertThat(c.iceHost("turn.gaterook.com")).isTrue();
    assertThat(c.iceHost("TURN.GateRook.com")).isTrue();
    assertThat(c.iceHost("stun.cloudflare.com")).isTrue();
    assertThat(c.iceHost("turn.cloudflare.com")).isTrue();
  }

  @Test
  void aSiblingOfTheServiceIsNoRelayByItself() {
    TeamsConfig c = config("https://teams.gaterook.com", TeamsConfig.ICE_HOSTS);
    assertThat(c.iceHost("a.turn.gaterook.com")).as("under a named host is no named host").isFalse();
    assertThat(c.iceHost("other.gaterook.com")).isFalse();
    assertThat(c.iceHost("gaterook.com")).isFalse();
    // A service hosted under a shared suffix has strangers as siblings.
    TeamsConfig shared = config("https://gaterook.herokuapp.com", "");
    assertThat(shared.iceHost("gaterook.herokuapp.com")).isTrue();
    assertThat(shared.iceHost("evil.herokuapp.com")).isFalse();
  }

  @Test
  void aHostElsewhereIsLeftOut() {
    TeamsConfig c = config("https://teams.gaterook.com", TeamsConfig.ICE_HOSTS);
    assertThat(c.iceHost("turn.gaterook.com.example")).isFalse();
    assertThat(c.iceHost("other.cloudflare.com")).isFalse();
    assertThat(c.iceHost("turn.cloudflare.com.example")).isFalse();
    assertThat(c.iceHost("a.stun.cloudflare.com")).isFalse();
    assertThat(c.iceHost("evilgaterook.com")).isFalse();
    assertThat(c.iceHost("192.168.1.1")).isFalse();
    assertThat(c.iceHost("localhost")).isFalse();
    assertThat(c.iceHost("")).isFalse();
    assertThat(c.iceHost(null)).isFalse();
  }

  @Test
  void aDevelopmentServiceOnThisComputerNamesItself() {
    TeamsConfig local = config("http://127.0.0.1:8443", "");
    assertThat(local.iceHost("127.0.0.1")).isTrue();
    assertThat(local.iceHost("10.0.0.1")).isFalse();
  }

  @Test
  void aBuildNamesMoreHosts() {
    TeamsConfig c = config("https://teams.gaterook.com", " relay.example.net , .turn.example.org ,");
    assertThat(c.iceHost("relay.example.net")).isTrue();
    assertThat(c.iceHost("other.example.net")).isFalse();
    assertThat(c.iceHost("eu.turn.example.org")).isTrue();
    assertThat(c.iceHost("turn.example.org")).as("a leading dot names what is under it").isFalse();
    assertThat(c.iceHost("turn.gaterook.com")).as("hosts named replace the default").isFalse();
    assertThat(c.iceHost("stun.cloudflare.com")).isFalse();
    assertThat(c.iceHost("turn.cloudflare.com")).isFalse();
  }

  /**
   * The email-identity key the build pins is the one the Team Service at https://teams.gaterook.com publishes: its RFC
   * 7638 thumbprint, worked out here again from the published JWK, which must be a point of P-256. It is never the
   * checkpoint key.
   */
  @Test
  void theBuildPinsTheEmailIdentityKeyOfTheLiveTeamService() {
    var jwk = com.gaterook.teams.protocol.TeamsJson.object().put("kty", "EC").put("crv", "P-256")
        .put("x", "VlPPklvYRhO9slf-Y2WKqzuw8qZRooVg7LVkH2GrhcM").put("y", "YmG7YmcfjLXkiNL-bk_20pRHUOI_xgmNjkpt-deVk-E");
    String thumbprint = com.gaterook.teams.protocol.EcKeys.thumbprint(com.gaterook.teams.protocol.EcKeys.fromJwk(jwk));
    assertThat(TeamsConfig.EMAIL_KEYS).isEqualTo(thumbprint).isNotEqualTo(CheckpointPins.PINNED);
    TeamsConfig release = new TeamsConfig("https://teams.gaterook.com", "", "", "", false, "", "", "", "", "", "", "",
        TeamsConfig.ICE_HOSTS, TeamsConfig.EMAIL_KEYS);
    assertThat(release.emailKeys()).containsExactly(thumbprint);
    assertThat(release.emailOffered()).isTrue();
    assertThat(release.offered()).contains("email");
  }

  @Test
  void anEmailedCodeIsOfferedOnlyWhereTheBuildPinsAnEmailIdentityKey() {
    TeamsConfig none = config("https://teams.gaterook.com", TeamsConfig.ICE_HOSTS);
    assertThat(none.emailOffered()).isFalse();
    assertThat(none.offered()).doesNotContain("email");
    assertThat(none.providers()).noneMatch(p -> p.id().equals("email"));
    TeamsConfig pinned = new TeamsConfig("https://teams.gaterook.com", "", "", "", false, "", "", "", "", "", "", "",
        TeamsConfig.ICE_HOSTS, " key-one , key-two ,");
    assertThat(pinned.emailKeys()).containsExactlyInAnyOrder("key-one", "key-two");
    assertThat(pinned.offered()).as("no client ids here: email alone").containsExactly("email");
    assertThat(pinned.emailIssuer()).isEqualTo("https://teams.gaterook.com/email");
    // The provider joins the verifiers once the pinned keys can be read.
    assertThat(pinned.providers()).noneMatch(p -> p.id().equals("email"));
    pinned.emailKeySource(kid -> null);
    assertThat(pinned.providers()).anySatisfy(p -> assertThat(p.id()).isEqualTo("email"));
  }
}
