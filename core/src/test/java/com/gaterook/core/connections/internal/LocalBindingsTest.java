package com.gaterook.core.connections.internal;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.secrets.SecretInfo;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/** What ties a connection to this computer when a copy moves it (docs/teams.md §8), setting by setting. */
class LocalBindingsTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final String KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE=\n"
      + "-----END OPENSSH PRIVATE KEY-----\n";

  /** The SSH credentials, a tunnel's and a jump host's, as the SSH connector and the tunnel section have them. */
  private static final JsonNode SSH = JSON.readTree("""
      {"type":"object","$defs":{"cred":{"type":"object","properties":{
        "method":{"enum":["vaultSshCa","privateKeyFile","privateKey","password"]},
        "privateKeyPath":{"type":"string","x-file-picker":"ssh-private-key"},
        "privateKey":{"type":"string","writeOnly":true},"password":{"type":"string","writeOnly":true}}}},
       "properties":{"connection":{"type":"object","properties":{"host":{"type":"string"}}},
        "credentials":{"$ref":"#/$defs/cred"},
        "sshTunnel":{"type":"object","properties":{"host":{"type":"string"},"credentials":{"$ref":"#/$defs/cred"}}},
        "jump":{"type":"object","properties":{"host":{"type":"string"},"credentials":{"$ref":"#/$defs/cred"}}},
        "hostKeys":{"type":"object","properties":{"pinned":{"type":"array","x-person-only":true}}}}}""");

  private static final JsonNode KUBE = JSON.readTree("""
      {"type":"object","properties":{"auth":{"enum":["token","kubeconfig","kubeconfig-file"]},
        "server":{"type":"string"},"token":{"type":"string","writeOnly":true},
        "kubeconfig":{"type":"string","writeOnly":true},"kubeconfigPath":{"type":"string","x-local-path":true},
        "context":{"type":"string"},"pinnedCluster":{"type":"object","x-person-only":true}}}""");

  private static final JsonNode CLOUD = JSON.readTree("""
      {"type":"object","properties":{"credentials":{"type":"object","properties":{
        "source":{"enum":["accessKey","profile"]},"accessKeyId":{"type":"string"},
        "secretAccessKey":{"type":"string","writeOnly":true},"profile":{"type":"string"}}},
       "google":{"type":"object","properties":{"source":{"enum":["adc","serviceAccountKey"]}}},
       "azure":{"type":"object","properties":{"source":{"enum":["cli","deviceCode","clientSecret"]}}}}}""");

  private static final JsonNode FILES = JSON.readTree("""
      {"type":"object","properties":{"connection":{"type":"object","properties":{
        "file":{"type":"string","x-file-picker":"sqlite-database"},"host":{"type":"string"}}}}}""");

  @TempDir
  Path dir;

  private LocalBindings.Context ctx(Map<String, LocalBindings.AwsKeys> aws, String pasted) {
    return new LocalBindings.Context() {
      @Override
      public Path home() {
        return dir;
      }

      @Override
      public LocalBindings.AwsKeys awsKeys(String name) {
        return aws.getOrDefault(name, new LocalBindings.AwsKeys("missing", null, null));
      }

      @Override
      public Optional<String> secretText(String pointer) {
        return Optional.ofNullable(pasted);
      }
    };
  }

  private LocalBindings.Assessment assess(JsonNode schema, String config) {
    return LocalBindings.assess(JSON.readTree(config), schema, Map.of(), ctx(Map.of(), null));
  }

  private static String quotedPath(Path path) {
    return JSON.writeValueAsString(path.toString());
  }

  @Test
  void anSshKeyFileGoesSealedAsAStoredKeyAndNamesItsFile() throws Exception {
    Path key = Files.writeString(dir.resolve("id_ed25519"), KEY);
    ObjectNode config = (ObjectNode) JSON.readTree("""
        {"connection":{"host":"ssh.example.test"},"credentials":{"method":"privateKeyFile","privateKeyPath":%s},
         "hostKeys":{"pinned":["SHA256:pin"]}}""".formatted(quotedPath(key)));
    LocalBindings.Assessment a = LocalBindings.assess(config, SSH, Map.of(), ctx(Map.of(), null));
    assertThat(a.skip()).isNull();
    assertThat(a.sends()).singleElement().satisfies(s -> {
      assertThat(s.kind()).isEqualTo("ssh-key-file");
      assertThat(s.words()).isEqualTo("the SSH key from " + key).doesNotContain("BEGIN");
    });
    ObjectNode values = JSON.createObjectNode();
    LocalBindings.apply(a.sends().getFirst(), config, SSH, values, ctx(Map.of(), null));
    assertThat(config.path("credentials").path("method").asString()).isEqualTo("privateKey");
    assertThat(config.path("credentials").has("privateKeyPath")).isFalse();
    assertThat(values.path("/credentials/privateKey").asString()).isEqualTo(KEY);

    // ~/ stands for the home folder, as the SSH connector reads it.
    assertThat(assess(SSH, """
        {"connection":{"host":"ssh.example.test"},"credentials":{"method":"privateKeyFile",
         "privateKeyPath":"~/id_ed25519"}}""").sends()).singleElement()
        .satisfies(s -> assertThat(s.words()).isEqualTo("the SSH key from ~/id_ed25519"));
  }

  @Test
  void aTunnelsAndAJumpHostsKeysAreNamedForWhatTheyOpen() throws Exception {
    Path key = Files.writeString(dir.resolve("tunnel"), KEY);
    LocalBindings.Assessment a = assess(SSH, """
        {"connection":{"host":"localhost"},"sshTunnel":{"host":"bastion.example.test",
         "credentials":{"method":"privateKeyFile","privateKeyPath":%s}},
         "jump":{"host":"","credentials":{"method":"password"}}}""".formatted(quotedPath(key)));
    assertThat(a.skip()).isNull();
    assertThat(a.sends()).extracting(LocalBindings.Send::words).containsExactly("the SSH key of its tunnel from " + key);
  }

  @Test
  void aKeyThatIsntOneOrThatAHardwareKeyHoldsStaysHere() throws Exception {
    Path notes = Files.writeString(dir.resolve("notes.txt"), "not a key");
    assertThat(assess(SSH, """
        {"credentials":{"method":"privateKeyFile","privateKeyPath":%s}}""".formatted(quotedPath(notes))).skip())
        .isEqualTo("the SSH key " + notes + " isn't an OpenSSH or PEM private key");
    assertThat(assess(SSH, """
        {"credentials":{"method":"privateKeyFile","privateKeyPath":%s}}""".formatted(quotedPath(dir.resolve("missing")))).skip())
        .endsWith("isn't a file on this computer");
    Path big = Files.writeString(dir.resolve("big"), "-----BEGIN PRIVATE KEY-----\n" + "A".repeat(20_001));
    assertThat(assess(SSH, """
        {"credentials":{"method":"privateKeyFile","privateKeyPath":%s}}""".formatted(quotedPath(big))).skip())
        .endsWith("is larger than 20,000 bytes");
    Path sk = Files.writeString(dir.resolve("id_sk"), securityKey());
    assertThat(assess(SSH, """
        {"credentials":{"method":"privateKeyFile","privateKeyPath":%s}}""".formatted(quotedPath(sk))).skip())
        .endsWith("belongs to a hardware security key, which stays with this computer");
  }

  @Test
  void vaultCertificatesAndCloudSignInsOfThisComputerStayHere() {
    assertThat(assess(SSH, "{\"credentials\":{\"method\":\"vaultSshCa\"}}").skip())
        .isEqualTo("it signs in with SSH certificates that Vault issues to this computer");
    assertThat(assess(CLOUD, "{\"google\":{\"source\":\"adc\"}}").skip())
        .isEqualTo("it uses the Google sign-in of this computer (gcloud auth application-default login)");
    assertThat(assess(CLOUD, "{\"azure\":{\"source\":\"cli\"}}").skip())
        .isEqualTo("it uses the Azure CLI sign-in of this computer (az login)");
    assertThat(assess(CLOUD, "{\"azure\":{\"source\":\"deviceCode\"}}").skip())
        .isEqualTo("it uses your sign-in in the browser, which stays on this computer");
    assertThat(assess(CLOUD, "{\"azure\":{\"source\":\"clientSecret\"}}").shareable()).isTrue();
  }

  @Test
  void anAwsProfilesLongTermKeysGoAsAnAccessKeyAndAnythingElseStays() throws Exception {
    var ctx = ctx(Map.of("dev", new LocalBindings.AwsKeys("keys", "AKIAEXAMPLE", "secret-7f3a"),
        "sso", new LocalBindings.AwsKeys("sso", null, null), "proc", new LocalBindings.AwsKeys("process", null, null),
        "temp", new LocalBindings.AwsKeys("temporary", null, null)), null);
    ObjectNode config = (ObjectNode) JSON.readTree("{\"credentials\":{\"source\":\"profile\",\"profile\":\"dev\"}}");
    LocalBindings.Assessment a = LocalBindings.assess(config, CLOUD, Map.of(), ctx);
    assertThat(a.sends()).singleElement().satisfies(s ->
        assertThat(s.words()).isEqualTo("the access key of its AWS profile dev").doesNotContain("secret-7f3a"));
    ObjectNode values = JSON.createObjectNode();
    LocalBindings.apply(a.sends().getFirst(), config, CLOUD, values, ctx);
    assertThat(config.path("credentials").toString()).isEqualTo("{\"source\":\"accessKey\",\"accessKeyId\":\"AKIAEXAMPLE\"}");
    assertThat(values.path("/credentials/secretAccessKey").asString()).isEqualTo("secret-7f3a");
    for (var e : Map.of("sso", "signs in with AWS SSO on this computer", "proc", "gets its keys from a program on "
        + "this computer (credential_process)", "temp", "holds temporary keys that a tool on this computer renews",
        "gone", "isn't on this computer").entrySet()) {
      assertThat(LocalBindings.assess(JSON.readTree("{\"credentials\":{\"source\":\"profile\",\"profile\":\""
          + e.getKey() + "\"}}"), CLOUD, Map.of(), ctx).skip()).isEqualTo("its AWS profile " + e.getKey() + " "
          + e.getValue());
    }
  }

  @Test
  void aKubeconfigFileGoesAsOneInlineContextUnlessItRunsAProgram() throws Exception {
    Path folder = Files.createDirectories(dir.resolve("kube"));
    Files.writeString(folder.resolve("ca.crt"), "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----\n");
    Files.writeString(folder.resolve("token"), "token-7f3a");
    Path config = Files.writeString(folder.resolve("config"), """
        apiVersion: v1
        kind: Config
        current-context: dev
        clusters:
        - {name: dev, cluster: {server: "https://k8s.example.test:6443", certificate-authority: ca.crt}}
        - {name: gke, cluster: {server: "https://gke.example.test"}}
        contexts:
        - {name: dev, context: {cluster: dev, user: dev, namespace: shop}}
        - {name: gke, context: {cluster: gke, user: gke}}
        users:
        - {name: dev, user: {tokenFile: token}}
        - {name: gke, user: {exec: {command: /usr/local/bin/gke-gcloud-auth-plugin}}}
        """);
    ObjectNode settings = (ObjectNode) JSON.readTree("""
        {"auth":"kubeconfig-file","kubeconfigPath":%s,"context":"dev","pinnedCluster":{"serverUrl":"x"}}"""
        .formatted(quotedPath(config)));
    LocalBindings.Assessment a = LocalBindings.assess(settings, KUBE, Map.of(), ctx(Map.of(), null));
    assertThat(a.sends()).singleElement().satisfies(s ->
        assertThat(s.words()).isEqualTo("the kubeconfig " + config + " (context dev) with ca.crt, token"));
    ObjectNode values = JSON.createObjectNode();
    LocalBindings.apply(a.sends().getFirst(), settings, KUBE, values, ctx(Map.of(), null));
    assertThat(settings.toString()).isEqualTo("{\"auth\":\"kubeconfig\",\"context\":\"dev\"}");
    JsonNode flat = JSON.readTree(values.path("/kubeconfig").asString());
    assertThat(flat.path("contexts")).hasSize(1);
    assertThat(flat.path("users").get(0).path("user").path("token").asString()).isEqualTo("token-7f3a");
    assertThat(new String(Base64.getDecoder().decode(flat.path("clusters").get(0).path("cluster")
        .path("certificate-authority-data").asString()), StandardCharsets.UTF_8)).contains("CA");
    assertThat(flat.toString()).doesNotContain(folder.toString());

    assertThat(assess(KUBE, """
        {"auth":"kubeconfig-file","kubeconfigPath":%s,"context":"gke"}""".formatted(quotedPath(config))).skip())
        .isEqualTo("its kubeconfig signs in with gke-gcloud-auth-plugin, a program on this computer");
    // A pasted kubeconfig that runs a program can't go either.
    assertThat(LocalBindings.assess(JSON.readTree("{\"auth\":\"kubeconfig\",\"context\":\"gke\"}"), KUBE, Map.of(),
        ctx(Map.of(), Files.readString(config))).skip())
        .isEqualTo("its kubeconfig signs in with gke-gcloud-auth-plugin, a program on this computer");
  }

  @Test
  void aKubeconfigFileReadsOnlyWhatTheConnectorReads() throws Exception {
    Path folder = Files.createDirectories(dir.resolve("a"));
    Path outside = Files.createTempFile("outside", ".key");
    try {
      Files.writeString(outside, "secret");
      Path config = Files.writeString(folder.resolve("config"), """
          apiVersion: v1
          kind: Config
          clusters: [{name: c, cluster: {server: "https://k8s.example.test"}}]
          contexts: [{name: c, context: {cluster: c, user: u}}]
          users: [{name: u, user: {tokenFile: %s}}]
          """.formatted(quotedPath(outside)));
      assertThat(assess(KUBE, """
          {"auth":"kubeconfig-file","kubeconfigPath":%s,"context":"c"}""".formatted(quotedPath(config))).skip())
          .contains("outside the folders the connector reads");
    } finally {
      Files.deleteIfExists(outside);
    }
    Path aliases = Files.writeString(folder.resolve("aliases"), """
        a: &x {name: c}
        clusters: [*x]
        """);
    assertThat(assess(KUBE, """
        {"auth":"kubeconfig-file","kubeconfigPath":%s}""".formatted(quotedPath(aliases))).skip()).contains("aliases");
  }

  @Test
  void aDatabaseFileOfThisComputerStaysHereAndAnAddressTravelsAsItIs() {
    assertThat(assess(FILES, "{\"connection\":{\"file\":\"~/shop/dev.sqlite3\"}}").skip())
        .isEqualTo("its database file ~/shop/dev.sqlite3 is on this computer");
    // How far an address reaches is the recipient's review to say (ReceivedCopies.reach), a loopback one too.
    assertThat(assess(FILES, "{\"connection\":{\"host\":\"127.0.0.1\"}}").shareable()).isTrue();
    assertThat(assess(FILES, "{\"connection\":{\"host\":\"db.internal\"}}").shareable()).isTrue();
    assertThat(assess(KUBE, "{\"auth\":\"token\",\"server\":\"https://localhost:6443\"}").shareable()).isTrue();
  }

  @Test
  void aVaultKvValueGoesSealedAndAnythingOnlyThisComputerGetsStays() {
    SecretInfo kv = info("vault", "reference", "vault://kv/dev/db#password", "team-vault");
    SecretInfo lease = info("vault", "short-lived", "vault://database/creds/dev", "team-vault");
    SecretInfo other = info("aws-sm", "reference", "aws-sm://dev/db", "aws");
    SecretInfo empty = info("local", "needs-value", null, null);
    JsonNode none = JSON.readTree("{}");
    assertThat(LocalBindings.assess(none, CLOUD, Map.of("/credentials/secretAccessKey", kv), ctx(Map.of(), null))
        .sends()).singleElement().satisfies(s ->
            assertThat(s.words()).isEqualTo("its secret-access-key from the Vault store team-vault"));
    assertThat(LocalBindings.assess(none, CLOUD, Map.of("/credentials/secretAccessKey", lease), ctx(Map.of(), null))
        .skip()).isEqualTo("its secret-access-key is a short-lived Vault credential issued to this computer");
    assertThat(LocalBindings.assess(none, CLOUD, Map.of("/credentials/secretAccessKey", other), ctx(Map.of(), null))
        .skip()).isEqualTo("its secret-access-key comes from aws, which a copy can't read for its host");
    assertThat(LocalBindings.assess(none, CLOUD, Map.of("/credentials/secretAccessKey", empty), ctx(Map.of(), null))
        .skip()).isEqualTo("its secret-access-key has no value on this computer");
  }

  @Test
  void whatChangedSinceItWasConfirmedIsntRead() throws Exception {
    Path key = Files.writeString(dir.resolve("id"), KEY);
    Path other = Files.writeString(dir.resolve("other"), KEY);
    ObjectNode config = (ObjectNode) JSON.readTree("""
        {"credentials":{"method":"privateKeyFile","privateKeyPath":%s}}""".formatted(quotedPath(other)));
    var confirmed = new LocalBindings.Send("ssh-key-file", "/credentials/privateKeyPath", key.toString(), "the SSH key");
    ObjectNode values = JSON.createObjectNode();
    assertThatThrownBy(() -> LocalBindings.apply(confirmed, config, SSH, values, ctx(Map.of(), null)))
        .isInstanceOf(LocalBindings.NotPortable.class).hasMessage("its settings changed since you shared it");
    assertThat(values.isEmpty()).isTrue();
    assertThat(config.path("credentials").path("method").asString()).isEqualTo("privateKeyFile");
  }

  private static SecretInfo info(String source, String state, String ref, String store) {
    return new SecretInfo("s1", "name", null, "/credentials/secretAccessKey", null, List.of(), source, 1, null, null,
        state, false, null, ref, store);
  }

  /** An OpenSSH private key file of a FIDO key: the magic, cipher, KDF, one key, its public blob's type. */
  private static String securityKey() {
    java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
    out.writeBytes("openssh-key-v1\0".getBytes(StandardCharsets.US_ASCII));
    for (String s : List.of("none", "none", "")) {
      string(out, s.getBytes(StandardCharsets.US_ASCII));
    }
    out.writeBytes(new byte[] {0, 0, 0, 1});
    java.io.ByteArrayOutputStream blob = new java.io.ByteArrayOutputStream();
    string(blob, "sk-ssh-ed25519@openssh.com".getBytes(StandardCharsets.US_ASCII));
    string(out, blob.toByteArray());
    return "-----BEGIN OPENSSH PRIVATE KEY-----\n" + Base64.getMimeEncoder().encodeToString(out.toByteArray())
        + "\n-----END OPENSSH PRIVATE KEY-----\n";
  }

  private static void string(java.io.ByteArrayOutputStream out, byte[] bytes) {
    out.writeBytes(java.nio.ByteBuffer.allocate(4).putInt(bytes.length).array());
    out.writeBytes(bytes);
  }
}
