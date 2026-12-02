package com.gaterook.core.endpoints;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.ProblemException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

class ConnectionImportFilesTest {

  @TempDir Path temporary;
  private static final String ID = "ci_0123456789ab";
  private static final JsonMapper JSON = JsonMapper.builder().build();

  @Test
  void literalCredentialsStayOutOfReviewAndAreClearedWhenTheSessionCloses() throws Exception {
    try (GatewayPaths paths = GatewayPaths.open(temporary.resolve("home"))) {
      ConnectionImportFiles files = new ConnectionImportFiles(paths, JSON);
      Path file = Path.of(files.create(ID));
      if (Files.getFileStore(file).supportsFileAttributeView("posix")) {
        assertThat(Files.getPosixFilePermissions(file)).isEqualTo(PosixFilePermissions.fromString("rw-------"));
        assertThat(Files.getPosixFilePermissions(file.getParent())).isEqualTo(PosixFilePermissions.fromString("rwx------"));
      }
      Files.writeString(file, manifest("""
          {"source":"local","value":"literal-import-test-password"}
          """).toString());
      var prepared = files.read(ID);
      assertThat(Files.exists(file)).isFalse();
      assertThat(prepared.manifest().toString()).doesNotContain("literal-import-test-password", "\"secrets\"")
          .contains("secretSources", "/credentials/password", "local");
      var secret = prepared.resolve("database").get("/credentials/password");
      assertThat(new String(secret.value())).isEqualTo("literal-import-test-password");
      secret.clear();
      assertThat(prepared.toString()).doesNotContain("literal-import-test-password");
      prepared.close();
      var after = prepared.resolve("database").get("/credentials/password");
      assertThat(after.value()).containsOnly('\0');
      after.clear();
    }
  }

  @Test
  void fileReferencesAreInertUntilThePersonConfirmsAndCanSelectAJsonKey() throws Exception {
    try (GatewayPaths paths = GatewayPaths.open(temporary.resolve("home"))) {
      ConnectionImportFiles files = new ConnectionImportFiles(paths, JSON);
      // By its real path: the system's temporary folder is behind a link on macOS.
      Path credentials = temporary.toRealPath().resolve("credentials.json");
      ObjectNode source = JsonNodeFactory.instance.objectNode().put("source", "file")
          .put("path", credentials.toString()).put("jsonPointer", "/database/password");
      Path file = Path.of(files.create(ID));
      Files.writeString(file, manifest(source.toString()).toString());
      try (var prepared = files.read(ID)) {
        assertThat(Files.exists(credentials)).isFalse();
        assertThat(prepared.manifest().at("/connections/0/secretSources/0/path").asText())
            .isEqualTo(credentials.toString());
        assertThatThrownBy(() -> prepared.resolve("database")).isInstanceOf(ProblemException.class);
        Files.writeString(credentials, "{\"database\":{\"password\":\"file-import-test-password\"}}");
        var secret = prepared.resolve("database").get("/credentials/password");
        assertThat(new String(secret.value())).isEqualTo("file-import-test-password");
        secret.clear();
        assertThat(prepared.manifest().toString()).doesNotContain("file-import-test-password");
      }
    }
  }

  @Test
  @EnabledOnOs({OS.LINUX, OS.MAC})
  void theReviewShowsWhereACredentialFileReallyIsAndTheReadChecksItAgain() throws Exception {
    try (GatewayPaths paths = GatewayPaths.open(temporary.resolve("home"))) {
      ConnectionImportFiles files = new ConnectionImportFiles(paths, JSON);
      Path real = temporary.toRealPath();
      Path elsewhere = Files.createDirectory(real.resolve("elsewhere"));
      Files.writeString(elsewhere.resolve("key.txt"), "linked-import-test-value");
      Path repository = Files.createDirectory(real.resolve("repository"));
      Files.createSymbolicLink(repository.resolve("config"), elsewhere);
      ObjectNode source = JsonNodeFactory.instance.objectNode().put("source", "file")
          .put("path", repository.resolve("config").resolve("key.txt").toString());
      Files.writeString(Path.of(files.create(ID)), manifest(source.toString()).toString());

      try (var prepared = files.read(ID)) {
        // The folder in the repository is a link: the person reads the file's own place, not the repository's.
        assertThat(prepared.manifest().at("/connections/0/secretSources/0/path").asText())
            .isEqualTo(elsewhere.resolve("key.txt").toString());
        var secret = prepared.resolve("database").get("/credentials/password");
        assertThat(new String(secret.value())).isEqualTo("linked-import-test-value");
        secret.clear();

        // The shown folder becomes a link after the review: the file behind it is another one, and isn't read.
        Path moved = Files.move(elsewhere, real.resolve("moved"));
        Files.writeString(Files.createDirectory(real.resolve("other")).resolve("key.txt"), "never-read-this-value");
        Files.createSymbolicLink(elsewhere, real.resolve("other"));
        assertThatThrownBy(() -> prepared.resolve("database")).isInstanceOf(ProblemException.class)
            .hasMessageContaining("symbolic link").hasMessageNotContaining("never-read-this-value");
        assertThat(Files.readString(moved.resolve("key.txt"))).isEqualTo("linked-import-test-value");
      }
    }
  }

  @Test
  @EnabledOnOs({OS.LINUX, OS.MAC})
  void aFileThatAppearsBehindALinkAfterTheReviewIsNotRead() throws Exception {
    try (GatewayPaths paths = GatewayPaths.open(temporary.resolve("home"))) {
      ConnectionImportFiles files = new ConnectionImportFiles(paths, JSON);
      Path real = temporary.toRealPath();
      Path repository = Files.createDirectory(real.resolve("repository"));
      Path named = repository.resolve("config").resolve("key.txt");
      ObjectNode source = JsonNodeFactory.instance.objectNode().put("source", "file").put("path", named.toString());
      Files.writeString(Path.of(files.create(ID)), manifest(source.toString()).toString());

      try (var prepared = files.read(ID)) {
        // Nothing there yet: the review shows the path as it was named.
        assertThat(prepared.manifest().at("/connections/0/secretSources/0/path").asText()).isEqualTo(named.toString());
        Path elsewhere = Files.createDirectory(real.resolve("elsewhere"));
        Files.writeString(elsewhere.resolve("key.txt"), "never-read-this-value");
        Files.createSymbolicLink(repository.resolve("config"), elsewhere);
        assertThatThrownBy(() -> prepared.resolve("database")).isInstanceOf(ProblemException.class)
            .hasMessageContaining("symbolic link").hasMessageNotContaining("never-read-this-value");
      }
    }
  }

  @Test
  void nothingInGateRooksOwnHomeIsACredentialSource() throws Exception {
    try (GatewayPaths paths = GatewayPaths.open(temporary.resolve("home"))) {
      ConnectionImportFiles files = new ConnectionImportFiles(paths, JSON);
      Path keyset = paths.home().resolve("master.keyset");
      Files.writeString(keyset, "{\"key\":[{\"keyData\":{\"value\":\"home-file-test-value\"}}]}");
      for (Path named : new Path[] {keyset, paths.home().resolve("missing.json"),
          paths.home().resolve("logs").resolve("..").resolve("master.keyset")}) {
        ObjectNode source = JsonNodeFactory.instance.objectNode().put("source", "file").put("path", named.toString())
            .put("jsonPointer", "/key/0/keyData/value");
        Files.writeString(Path.of(files.create(ID)), manifest(source.toString()).toString());
        assertThatThrownBy(() -> files.read(ID)).isInstanceOf(ProblemException.class)
            .hasMessageContaining("GateRook's own files").hasMessageNotContaining("home-file-test-value");
        files.delete(ID);
      }
    }
  }

  @Test
  @EnabledOnOs({OS.LINUX, OS.MAC})
  void aLinkIntoGateRooksHomeIsNotACredentialSourceEither() throws Exception {
    try (GatewayPaths paths = GatewayPaths.open(temporary.resolve("home"))) {
      ConnectionImportFiles files = new ConnectionImportFiles(paths, JSON);
      Files.writeString(paths.home().resolve("master.keyset"), "{\"value\":\"home-file-test-value\"}");
      Path repository = Files.createDirectory(temporary.toRealPath().resolve("repository"));
      Files.createSymbolicLink(repository.resolve("config"), paths.home());
      ObjectNode source = JsonNodeFactory.instance.objectNode().put("source", "file")
          .put("path", repository.resolve("config").resolve("master.keyset").toString()).put("jsonPointer", "/value");
      Files.writeString(Path.of(files.create(ID)), manifest(source.toString()).toString());
      assertThatThrownBy(() -> files.read(ID)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("GateRook's own files").hasMessageNotContaining("home-file-test-value");
    }
  }

  @Test
  void storeBootstrapLiteralsAreRedactedAndFilesStayUnreadUntilExplicitResolution() throws Exception {
    try (GatewayPaths paths = GatewayPaths.open(temporary.resolve("home"))) {
      ConnectionImportFiles files = new ConnectionImportFiles(paths, JSON);
      ObjectNode manifest = JSON.createObjectNode().put("version", 1);
      manifest.putArray("connections");
      ObjectNode store = manifest.putArray("stores").addObject().put("id", "vault-discovery");
      ObjectNode secrets = store.putObject("secrets");
      secrets.putObject("/auth/token").put("source", "local").put("value", "store-bootstrap-value");
      secrets.putObject("/auth/secretId").put("source", "file").put("path", temporary.resolve("missing-file").toString());
      Path file = Path.of(files.create(ID));
      Files.writeString(file, manifest.toString());
      var prepared = files.read(ID);
      assertThat(prepared.manifest().toString()).contains("secretSources", "missing-file").doesNotContain("store-bootstrap-value", "\"secrets\"");
      var token = prepared.storeSecrets().get("vault-discovery").get("/auth/token");
      var value = token.resolve();
      assertThat(new String(value.value())).isEqualTo("store-bootstrap-value");
      value.clear();
      prepared.close();
      var cleared = token.resolve();
      assertThat(cleared.value()).containsOnly('\0');
      cleared.clear();
    }
  }

  @Test
  void storeBootstrapRejectsExternalReferencesAndUnknownCredentialFields() throws Exception {
    try (GatewayPaths paths = GatewayPaths.open(temporary.resolve("home"))) {
      ConnectionImportFiles files = new ConnectionImportFiles(paths, JSON);
      for (String field : new String[] {"/auth/token", "/auth/other"}) {
        ObjectNode manifest = JSON.createObjectNode().put("version", 1);
        manifest.putArray("connections");
        manifest.putArray("stores").addObject().put("id", "vault-discovery").putObject("secrets")
            .putObject(field).put("source", "reference").put("ref", "vault://kv/bootstrap#token");
        Path file = Path.of(files.create(ID));
        Files.writeString(file, manifest.toString());
        assertThatThrownBy(() -> files.read(ID)).isInstanceOf(ProblemException.class);
        files.delete(ID);
      }
    }
  }

  @Test
  void vaultKeysArePreservedAsReferencesWithoutResolvingThem() throws Exception {
    try (GatewayPaths paths = GatewayPaths.open(temporary.resolve("home"))) {
      ConnectionImportFiles files = new ConnectionImportFiles(paths, JSON);
      Path file = Path.of(files.create(ID));
      Files.writeString(file, manifest("""
          {"source":"reference","ref":"vault://kv/example/dev#password","store":"store-example"}
          """).toString());
      try (var prepared = files.read(ID)) {
        var secret = prepared.resolve("database").get("/credentials/password");
        assertThat(secret.isLocal()).isFalse();
        assertThat(secret.reference()).isEqualTo("vault://kv/example/dev#password");
        assertThat(secret.store()).isEqualTo("store-example");
      }
    }
  }

  @Test
  @EnabledOnOs({OS.LINUX, OS.MAC})
  void rejectsFileReplacementBySymlinkAndNeverEchoesInvalidJson() throws Exception {
    try (GatewayPaths paths = GatewayPaths.open(temporary.resolve("home"))) {
      ConnectionImportFiles files = new ConnectionImportFiles(paths, JSON);
      Path file = Path.of(files.create(ID));
      Path other = temporary.resolve("other.json");
      Files.writeString(other, manifest("{\"source\":\"local\",\"value\":\"never-echo-this-secret\"}").toString());
      Files.delete(file);
      Files.createSymbolicLink(file, other);
      assertThatThrownBy(() -> files.read(ID)).isInstanceOf(ProblemException.class)
          .hasMessageNotContaining("never-echo-this-secret");
      Files.delete(file);
      Files.writeString(file, "{\"value\":\"never-echo-this-secret\" garbage");
      assertThatThrownBy(() -> files.read(ID)).isInstanceOf(ProblemException.class)
          .hasMessageNotContaining("never-echo-this-secret");
      Files.writeString(file, " ".repeat(ConnectionImportService.MAX_BYTES + 1));
      assertThatThrownBy(() -> files.read(ID)).isInstanceOf(ProblemException.class);
      assertThatThrownBy(() -> files.create("../../outside")).isInstanceOf(ProblemException.class);
      assertThat(Files.exists(other)).isTrue();
    }
  }

  @Test
  @EnabledOnOs({OS.LINUX, OS.MAC})
  void restartRemovesUnconsumedOwnedFilesWithoutTouchingUnrelatedFilesOrSymlinkTargets() throws Exception {
    try (GatewayPaths paths = GatewayPaths.open(temporary.resolve("home"))) {
      ConnectionImportFiles files = new ConnectionImportFiles(paths, JSON);
      Path oldFile = Path.of(files.create(ID));
      Files.writeString(oldFile, "unsubmitted private import");
      Path unrelated = oldFile.resolveSibling("notes.txt");
      Files.writeString(unrelated, "keep this");
      Path target = temporary.resolve("keep.json");
      Files.writeString(target, "keep target");
      Path link = oldFile.resolveSibling("ci_abcdefghijkl.json");
      Files.createSymbolicLink(link, target);
      new ConnectionImportFiles(paths, JSON);
      assertThat(Files.exists(oldFile)).isFalse();
      assertThat(Files.isSymbolicLink(link)).isFalse();
      assertThat(Files.readString(target)).isEqualTo("keep target");
      assertThat(Files.readString(unrelated)).isEqualTo("keep this");
    }
  }

  private static ObjectNode manifest(String secret) {
    ObjectNode manifest = JsonNodeFactory.instance.objectNode().put("version", 1);
    ObjectNode candidate = manifest.putArray("connections").addObject().put("id", "database")
        .put("name", "example-dev-db").put("type", "pgfake").put("env", "dev");
    candidate.putObject("config").putObject("connection").put("host", "database.test");
    candidate.putArray("evidence").add("config/application-dev.yml");
    candidate.putArray("credentialHints");
    candidate.putArray("warnings");
    candidate.putObject("secrets").set("/credentials/password", JSON.readTree(secret));
    manifest.putArray("warnings");
    return manifest;
  }
}
