package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.testfixtures.TestCore;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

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
  void aUrlInItsSetting() {
    assertThat(ReceivedCopies.reach(TestCore.json("{\"url\":\"http://127.0.0.1:9090/metrics\"}")))
        .isEqualTo("this-computer");
    assertThat(ReceivedCopies.reach(TestCore.json("{\"serverUrl\":\"https://grafana.internal/\"}")))
        .isEqualTo("private-network");
    assertThat(ReceivedCopies.reach(TestCore.json("{\"databaseUrl\":\"https://db.example.com\"}")))
        .isEqualTo("internet");
  }

  @Test
  void aListOfUrlsAsTheHttpApiConnectorKeepsIt() {
    // The HTTP API connector's addresses are its baseUrls: an API on this computer is said to be one.
    assertThat(ReceivedCopies.reach(TestCore.json("{\"baseUrls\":[\"http://127.0.0.1:40123\"],"
        + "\"auth\":{\"type\":\"bearer\"},\"advanced\":{\"allowPlainHttp\":true}}"))).isEqualTo("this-computer");
    assertThat(ReceivedCopies.reach(TestCore.json("{\"baseUrls\":[\"https://api.example.com\","
        + "\"http://10.0.0.7:8080/v1\"]}"))).isEqualTo("private-network");
    assertThat(ReceivedCopies.reach(TestCore.json("{\"baseUrls\":[\"https://api.example.com/v1\"]}")))
        .isEqualTo("internet");
    assertThat(ReceivedCopies.reach(TestCore.json("{\"urls\":[\"http://[::1]:9200\"]}"))).isEqualTo("this-computer");
  }

  @Test
  void aHostBesideItsPort() {
    assertThat(ReceivedCopies.reach(TestCore.json("{\"host\":\"127.0.0.1\",\"port\":5432}")))
        .isEqualTo("this-computer");
    assertThat(ReceivedCopies.reach(TestCore.json("{\"host\":\"192.168.1.20\",\"port\":6379}")))
        .isEqualTo("private-network");
    assertThat(ReceivedCopies.reach(TestCore.json("{\"connection\":{\"host\":\"db.example.com\",\"port\":3306}}")))
        .isEqualTo("internet");
  }

  @Test
  void whatNamesWhereItGoesAndWhatDoesNot() {
    for (String key : new String[] {"url", "baseurls", "serverurl", "uri", "uris", "host", "hosts", "apiaddress",
        "endpoint", "contactpoints", "connectionstring", "dsn"}) {
      assertThat(ReceivedCopies.addressKey(key)).as(key).isTrue();
    }
    for (String key : new String[] {"knownhosts", "port", "keyspaces", "points", "status", "database"}) {
      assertThat(ReceivedCopies.addressKey(key)).as(key).isFalse();
    }
    // An SSH host's known keys name hosts, but the connection doesn't go there.
    assertThat(ReceivedCopies.reach(TestCore.json("{\"host\":\"db.example.com\","
        + "\"knownHosts\":\"bastion ssh-ed25519 AAAAC3Nza\"}"))).isEqualTo("internet");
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

  @Test
  void theClusterThatAPastedKubeconfigNamesAndAProxy() {
    assertThat(ReceivedCopies.reach(ReceivedCopies.settings(kube("https://127.0.0.1:6443", null))))
        .isEqualTo("this-computer");
    assertThat(ReceivedCopies.reach(ReceivedCopies.settings(kube("https://k8s.example.com:6443",
        "http://10.0.0.8:3128")))).isEqualTo("private-network");
    assertThat(ReceivedCopies.reach(ReceivedCopies.settings(kube("https://k8s.example.com:6443", null))))
        .isEqualTo("internet");
    assertThat(ReceivedCopies.reach(TestCore.json("{\"auth\":\"token\",\"server\":\"https://k8s.example.com\","
        + "\"proxy\":\"http://127.0.0.1:3128\"}"))).isEqualTo("this-computer");
  }

  /** A Kubernetes connection whose pasted kubeconfig names a cluster at {@code server}. */
  private static JsonNode kube(String server, String proxy) {
    ObjectNode kubeconfig = TestCore.JSON.createObjectNode().put("current-context", "dev");
    ObjectNode cluster = kubeconfig.putArray("clusters").addObject().put("name", "dev").putObject("cluster")
        .put("server", server);
    if (proxy != null) {
      cluster.put("proxy-url", proxy);
    }
    kubeconfig.putArray("contexts").addObject().put("name", "dev").putObject("context").put("cluster", "dev")
        .put("user", "dev");
    kubeconfig.putArray("users").addObject().put("name", "dev").putObject("user").put("token", "token-7f3a");
    ObjectNode entry = TestCore.JSON.createObjectNode();
    entry.putObject("config").put("auth", "kubeconfig");
    entry.putObject("secrets").put("/kubeconfig", kubeconfig.toString());
    return entry;
  }
}
