package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.testfixtures.TestCore;
import org.junit.jupiter.api.Test;

/** How far a copy's connection reaches from the recipient's computer, read from its settings (docs/teams.md §8). */
class CopyReachTest {

  @Test
  void anAddressOfThisComputerInAnySpelling() {
    for (String a : new String[] {"localhost", "LOCALHOST.", "db.localhost", "127.0.0.1", "127.0.0.1:5432",
        "[::1]:5432", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "0.0.0.0", "mongodb://app@127.0.0.1:27017/db"}) {
      assertThat(ReceivedCopies.reachOf(a)).as(a).isEqualTo("this-computer");
    }
  }

  @Test
  void aPrivateNetwork() {
    for (String a : new String[] {"10.1.2.3", "192.168.0.10:3306", "172.20.0.4", "169.254.169.254", "fd00::1",
        "[fe80::1]", "100.64.0.1", "postgres", "db.internal", "nas.local.", "https://wiki.corp/api"}) {
      assertThat(ReceivedCopies.reachOf(a)).as(a).isEqualTo("private-network");
    }
  }

  @Test
  void theInternet() {
    for (String a : new String[] {"db.example.com", "https://api.example.com/v1?x=1", "8.8.8.8", "2001:db8::1",
        "user@db.example.com:5432"}) {
      assertThat(ReceivedCopies.reachOf(a)).as(a).isEqualTo("internet");
    }
  }

  @Test
  void theSettingsThatNameAnAddressAreRead() {
    assertThat(ReceivedCopies.reach(TestCore.json("{\"uri\":\"bolt://127.0.0.1:7687\"}"))).isEqualTo("this-computer");
    assertThat(ReceivedCopies.reach(TestCore.json("{\"connection\":{\"host\":\"db.example.com\"},"
        + "\"contactPoints\":[\"10.0.0.5:9042\"]}"))).isEqualTo("private-network");
    assertThat(ReceivedCopies.reach(TestCore.json("{\"hosts\":\"a.example.com:9042,127.0.0.1:9042\"}")))
        .isEqualTo("this-computer");
    // A list of names that aren't addresses is no address.
    assertThat(ReceivedCopies.reach(TestCore.json("{\"connection\":{\"host\":\"db.example.com\"},"
        + "\"keyspaces\":[\"local\",\"internal\"]}"))).isEqualTo("internet");
    assertThat(ReceivedCopies.reach(TestCore.json("{\"connection\":{\"host\":\"db.example.com\"},"
        + "\"sshTunnel\":{\"host\":\"bastion.example.com\"}}"))).isEqualTo("ssh-tunnel");
  }
}
