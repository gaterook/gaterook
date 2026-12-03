package com.gaterook.e2e.builtin;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.connector.api.ConnectorManifest;
import com.gaterook.core.connections.internal.LocalBindings;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * The rules of what a teammate's copy takes from this computer (docs/teams.md §8) against the connection schemas the
 * built-in connectors ship: each setting that ties a connection to this computer is found where the real schema puts
 * it, a key file or a profile goes as a stored secret the connector's own schema has, and a command, a sign-in or a
 * file of this computer keeps the connection out.
 */
class CopyPortabilitySchemasTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final String KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE=\n"
      + "-----END OPENSSH PRIVATE KEY-----\n";
  private static Map<String, ConnectorManifest> manifests;

  @TempDir
  Path dir;

  @BeforeAll
  static void load() {
    manifests = BuiltInManifests.load();
  }

  private LocalBindings.Context ctx() {
    return new LocalBindings.Context() {
      @Override
      public Path home() {
        return dir;
      }

      @Override
      public LocalBindings.AwsKeys awsKeys(String name) {
        return name.equals("dev") ? new LocalBindings.AwsKeys("keys", "AKIAEXAMPLEEXAMPLE", "secret")
            : new LocalBindings.AwsKeys("process", null, null);
      }

      @Override
      public Optional<String> secretText(String pointer) {
        return Optional.empty();
      }
    };
  }

  private LocalBindings.Assessment assess(String type, String config) {
    JsonNode schema = manifests.get(type).configSchema();
    return LocalBindings.assess(JSON.readTree(config), schema, Map.of(), ctx());
  }

  @Test
  void sshKeyFilesOfEverySshSectionGoAsStoredKeys() throws Exception {
    Path key = Files.writeString(dir.resolve("id_ed25519"), KEY);
    String keyPath = JSON.writeValueAsString(key.toString());
    for (String type : new String[] {"ssh", "ssh-logs"}) {
      ObjectNode config = (ObjectNode) JSON.readTree("""
          {"connection":{"host":"ssh.example.test","port":22,"username":"deploy"},
           "credentials":{"method":"privateKeyFile","privateKeyPath":%s}}""".formatted(keyPath));
      JsonNode schema = manifests.get(type).configSchema();
      LocalBindings.Assessment a = LocalBindings.assess(config, schema, Map.of(), ctx());
      assertThat(a.skip()).as(type).isNull();
      assertThat(a.sends()).as(type).extracting(LocalBindings.Send::words).containsExactly("the SSH key from " + key);
      ObjectNode values = JSON.createObjectNode();
      LocalBindings.apply(a.sends().getFirst(), config, schema, values, ctx());
      assertThat(config.path("credentials").path("method").asString()).as(type).isEqualTo("privateKey");
      assertThat(values.path("/credentials/privateKey").asString()).as(type).isEqualTo(KEY);
    }
    assertThat(assess("ssh", """
        {"connection":{"host":"ssh.example.test"},"credentials":{"method":"password"},
         "jump":{"host":"bastion.example.test","credentials":{"method":"privateKeyFile","privateKeyPath":%s}}}"""
        .formatted(keyPath)).sends()).extracting(LocalBindings.Send::words)
        .containsExactly("the SSH key of its jump host from " + key);
    for (String type : new String[] {"postgres", "mysql", "mongodb", "redis"}) {
      assertThat(manifests.get(type).configSchema().toString()).as(type + " has the tunnel section").contains("sshTunnel");
      LocalBindings.Assessment a = assess(type, """
          {"connection":{"host":"localhost","port":5432},"sshTunnel":{"host":"bastion.example.test","port":22,
           "username":"tunnel","credentials":{"method":"privateKeyFile","privateKeyPath":%s}}}""".formatted(keyPath));
      assertThat(a.skip()).as(type).isNull();
      assertThat(a.sends()).as(type).extracting(LocalBindings.Send::words)
          .containsExactly("the SSH key of its tunnel from " + key);
    }
    assertThat(assess("ssh", "{\"connection\":{\"host\":\"ssh.example.test\"},\"credentials\":{\"method\":\"vaultSshCa\"}}")
        .skip()).isEqualTo("it signs in with SSH certificates that Vault issues to this computer");
  }

  @Test
  void kubeconfigFilesGoAsOneContextUnlessTheyRunAProgram() throws Exception {
    Path folder = Files.createDirectories(dir.resolve("kube"));
    Files.writeString(folder.resolve("token"), "token-value");
    Path config = Files.writeString(folder.resolve("config"), """
        apiVersion: v1
        kind: Config
        clusters:
        - {name: dev, cluster: {server: "https://k8s.example.test"}}
        - {name: gke, cluster: {server: "https://gke.example.test"}}
        contexts:
        - {name: dev, context: {cluster: dev, user: dev}}
        - {name: gke, context: {cluster: gke, user: gke}}
        users:
        - {name: dev, user: {tokenFile: token}}
        - {name: gke, user: {exec: {command: gke-gcloud-auth-plugin}}}
        """);
    String configPath = JSON.writeValueAsString(config.toString());
    ObjectNode settings = (ObjectNode) JSON.readTree("""
        {"auth":"kubeconfig-file","kubeconfigPath":%s,"context":"dev"}""".formatted(configPath));
    JsonNode schema = manifests.get("kubernetes").configSchema();
    LocalBindings.Assessment a = LocalBindings.assess(settings, schema, Map.of(), ctx());
    assertThat(a.sends()).extracting(LocalBindings.Send::words)
        .containsExactly("the kubeconfig " + config + " (context dev) with token");
    ObjectNode values = JSON.createObjectNode();
    LocalBindings.apply(a.sends().getFirst(), settings, schema, values, ctx());
    assertThat(settings.path("auth").asString()).isEqualTo("kubeconfig");
    assertThat(values.has("/kubeconfig")).isTrue();
    assertThat(assess("kubernetes", """
        {"auth":"kubeconfig-file","kubeconfigPath":%s,"context":"gke"}""".formatted(configPath)).skip())
        .isEqualTo("its kubeconfig signs in with gke-gcloud-auth-plugin, a program on this computer");
  }

  @Test
  void awsProfilesGoAsAccessKeysWhereEveryAwsConnectorKeepsThem() {
    for (var e : Map.of("aws", "{\"regions\":[\"eu-central-1\"],\"credentials\":{\"source\":\"profile\",\"profile\":\"%s\"}}",
        "athena", "{\"region\":\"eu-central-1\",\"credentials\":{\"source\":\"profile\",\"profile\":\"%s\"}}",
        "dynamodb", "{\"region\":\"eu-central-1\",\"credentials\":{\"source\":\"profile\",\"profile\":\"%s\"}}",
        "redshift", "{\"region\":\"eu-central-1\",\"credentials\":{\"source\":\"profile\",\"profile\":\"%s\"}}",
        "s3", "{\"region\":\"eu-central-1\",\"credentials\":{\"source\":\"profile\",\"profile\":\"%s\"}}",
        "cloudwatch", "{\"backend\":\"cloudwatch\",\"region\":\"eu-central-1\",\"credentials\":{\"source\":\"profile\",\"profile\":\"%s\"}}",
        "opensearch", "{\"backend\":\"opensearch\",\"url\":\"https://search.example.test\",\"auth\":{\"mode\":\"awsSigV4\","
            + "\"awsRegion\":\"eu-central-1\",\"awsCredentials\":{\"source\":\"profile\",\"profile\":\"%s\"}}}").entrySet()) {
      assertThat(manifests).as(e.getKey()).containsKey(e.getKey());
      assertThat(assess(e.getKey(), e.getValue().formatted("dev")).sends()).as(e.getKey())
          .extracting(LocalBindings.Send::words).containsExactly("the access key of its AWS profile dev");
      assertThat(assess(e.getKey(), e.getValue().formatted("sso-dev")).skip()).as(e.getKey())
          .isEqualTo("its AWS profile sso-dev gets its keys from a program on this computer (credential_process)");
    }
  }

  @Test
  void signInsAndFilesOfThisComputerKeepTheConnectionOut() {
    for (String type : new String[] {"gcp", "bigquery", "spanner", "firestore", "firebase-rtdb", "gcp-logging"}) {
      assertThat(assess(type, "{\"backend\":\"gcp-logging\",\"credentials\":{\"source\":\"adc\"}}").skip()).as(type)
          .isEqualTo("it uses the Google sign-in of this computer (gcloud auth application-default login)");
    }
    for (String type : new String[] {"azure", "azure-monitor"}) {
      assertThat(assess(type, "{\"backend\":\"azure-monitor\",\"credentials\":{\"source\":\"cli\"}}").skip()).as(type)
          .isEqualTo("it uses the Azure CLI sign-in of this computer (az login)");
      assertThat(assess(type, "{\"backend\":\"azure-monitor\",\"credentials\":{\"source\":\"deviceCode\"}}").skip())
          .as(type).isEqualTo("it uses your sign-in in the browser, which stays on this computer");
    }
    assertThat(assess("sqlite", "{\"connection\":{\"file\":\"~/shop/dev.sqlite3\"}}").skip())
        .isEqualTo("its database file ~/shop/dev.sqlite3 is on this computer");
    assertThat(assess("postgres", "{\"connection\":{\"host\":\"db.example.test\",\"port\":5432}}").shareable()).isTrue();
  }
}
