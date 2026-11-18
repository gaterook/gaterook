package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

/** Which STUN and TURN hosts the Team Service may name for a rendezvous (docs/teams.md §10). */
class TeamsConfigTest {

  private static TeamsConfig config(String url, String iceHosts) {
    return new TeamsConfig(url, "", "", "", false, "", "", "", "", "", iceHosts);
  }

  @Test
  void theServicesOwnHostAndTheHostsTheBuildNames() {
    TeamsConfig c = config("https://teams.gaterook.com", TeamsConfig.ICE_HOSTS);
    assertThat(c.iceHost("teams.gaterook.com")).isTrue();
    assertThat(c.iceHost("turn.gaterook.com")).isTrue();
    assertThat(c.iceHost("TURN.GateRook.com")).isTrue();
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
  }
}
