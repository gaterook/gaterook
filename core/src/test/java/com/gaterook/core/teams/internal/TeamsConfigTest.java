package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

/** Which STUN and TURN hosts the Team Service may name for a rendezvous (docs/teams.md §10). */
class TeamsConfigTest {

  private static TeamsConfig config(String url, String iceHosts) {
    return new TeamsConfig(url, "", "", "", false, "", "", "", "", "", iceHosts);
  }

  @Test
  void theServicesOwnHostAndItsSiblingsRelay() {
    TeamsConfig c = config("https://teams.gaterook.com", "");
    assertThat(c.iceHost("teams.gaterook.com")).isTrue();
    assertThat(c.iceHost("turn.gaterook.com")).isTrue();
    assertThat(c.iceHost("TURN.GateRook.com")).isTrue();
    assertThat(c.iceHost("a.turn.gaterook.com")).isTrue();
  }

  @Test
  void aHostElsewhereIsLeftOut() {
    TeamsConfig c = config("https://teams.gaterook.com", "");
    assertThat(c.iceHost("gaterook.com")).as("the parent itself is no sibling").isFalse();
    assertThat(c.iceHost("turn.gaterook.com.example")).isFalse();
    assertThat(c.iceHost("evilgaterook.com")).isFalse();
    assertThat(c.iceHost("192.168.1.1")).isFalse();
    assertThat(c.iceHost("localhost")).isFalse();
    assertThat(c.iceHost("")).isFalse();
    assertThat(c.iceHost(null)).isFalse();
  }

  @Test
  void anAddressOrABareNameHasNoSiblings() {
    TeamsConfig local = config("http://127.0.0.1:8443", "");
    assertThat(local.iceHost("127.0.0.1")).isTrue();
    assertThat(local.iceHost("10.0.0.1")).isFalse();
    assertThat(local.iceHost("1.0.0.1")).as("an address is no domain").isFalse();
    TeamsConfig two = config("https://gaterook.example", "");
    assertThat(two.iceHost("gaterook.example")).isTrue();
    assertThat(two.iceHost("turn.example")).as("two labels share nothing").isFalse();
  }

  @Test
  void aBuildNamesMoreHosts() {
    TeamsConfig c = config("https://teams.gaterook.com", " relay.example.net , .turn.example.org ,");
    assertThat(c.iceHost("relay.example.net")).isTrue();
    assertThat(c.iceHost("other.example.net")).isFalse();
    assertThat(c.iceHost("eu.turn.example.org")).isTrue();
    assertThat(c.iceHost("turn.example.org")).as("a leading dot names what is under it").isFalse();
  }
}
