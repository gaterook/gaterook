package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.LoggerContext;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.gaterook.connector.api.Env;
import com.gaterook.core.connections.ConnectionConfigs;
import com.gaterook.core.connections.ConnectionService;
import com.gaterook.core.endpoints.EndpointConnections;
import com.gaterook.core.endpoints.EndpointService;
import com.gaterook.core.endpoints.EndpointShareService;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.Taint;
import com.gaterook.core.secrets.SecretOwner;
import com.gaterook.core.secrets.SecretService;
import com.gaterook.core.teams.internal.CopyPackages;
import com.gaterook.core.teams.internal.CopyStore;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.core.teams.internal.RestrictedEndpoints;
import com.gaterook.core.teams.internal.ShareStore;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.core.teams.internal.TeamEvents;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Distribution;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * A copy of connections that depend on the sharer's computer (docs/teams.md §8): the person sharing is told what goes
 * sealed (an SSH key read from a file) and what stays (a kubeconfig that runs a program of this computer), and shares
 * only with the plan they saw. The key arrives working, kept in the recipient's GateRook as a stored secret with the
 * sharer's host-key pin; the program's connection never goes, and stays out of the share whatever changes later. The
 * key's text is nowhere but in the sealed package: not in what the pages, the prompt, the Team Service, the
 * transport, the recipient's review or the logs see; and a package that was tampered with, that names a file of the
 * recipient's computer or that signs in as that computer, is refused. A host added after sharing gets no connection
 * that signs in as the sharer's computer.
 */
class CopyTransfersIT {

  private static final String CANARY = "CANARY7f3aKEYBODY";
  private static final String KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\n"
      + "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW" + CANARY + "\n"
      + "-----END OPENSSH PRIVATE KEY-----\n";
  private static final String PIN = "SHA256:pinned-host-key-of-ssh-test";

  @Test
  void theSharerSeesWhatGoesTheKeyArrivesWorkingAndTheProgramStaysOut() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    ListAppender<ILoggingEvent> logs = new ListAppender<>();
    Logger root = ((LoggerContext) LoggerFactory.getILoggerFactory()).getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME);
    logs.start();
    root.addAppender(logs);
    Path dir = Files.createTempDirectory("copy-transfers");
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("xfer-host");
        TestCore bob = world.start("xfer-bob"); FakeDesktop hostDesktop = new FakeDesktop(host, air, 'A');
        FakeDesktop bobDesktop = new FakeDesktop(bob, air, 'B')) {
      hostDesktop.attached(host);
      bobDesktop.attached(bob);
      world.signIn(host, "alice");

      // An endpoint with an SSH-like connection whose key is a file here, and a cluster whose kubeconfig runs
      // gke-gcloud-auth-plugin.
      Path key = dir.resolve("id_ed25519");
      Files.writeString(key, KEY);
      Path kube = dir.resolve("config");
      Files.writeString(kube, """
          apiVersion: v1
          kind: Config
          current-context: gke
          clusters:
          - name: gke
            cluster: {server: "https://gke.test:443"}
          contexts:
          - name: gke
            context: {cluster: gke, user: gke}
          users:
          - name: gke
            user:
              exec: {apiVersion: client.authentication.k8s.io/v1beta1, command: gke-gcloud-auth-plugin}
          """);
      ConnectionService connections = host.bean(ConnectionService.class);
      ObjectNode ssh = TeamsJson.object();
      ssh.putObject("connection").put("host", "ssh.test").put("port", 22);
      ssh.putObject("credentials").put("method", "privateKeyFile").put("privateKeyPath", key.toString());
      ssh.putObject("hostKeys").putArray("pinned").add(PIN);
      connections.create("stage-ssh", "keyfake", Env.DEV, ssh, Map.of(), "test");
      ObjectNode gke = TeamsJson.object().put("auth", "kubeconfig-file").put("kubeconfigPath", kube.toString())
          .put("context", "gke");
      connections.create("gke-dev", "kubefake", Env.DEV, gke, Map.of(), "test");
      EndpointService endpoints = host.bean(EndpointService.class);
      endpoints.create("stage-share", null, EndpointService.StartFrom.EMPTY, null);
      host.bean(EndpointConnections.class).add("stage-share", "stage-ssh", null);
      host.bean(EndpointConnections.class).add("stage-share", "gke-dev", null);

      // What goes, before sharing: the key from its file, sealed; the cluster stays, with the reason.
      Shares shares = host.bean(Shares.class);
      List<Shares.Offered> tools = List.of(new Shares.Offered("stage-ssh", "key_read", "READ_ONLY"),
          new Shares.Offered("gke-dev", "kube_get", "READ_ONLY"));
      Shares.TransferPlan plan = shares.transferPlan("stage-share", tools);
      assertThat(plan.connections()).extracting(Shares.TransferItem::connection)
          .containsExactly("stage-ssh", "gke-dev");
      assertThat(plan.connections().get(0).sends()).containsExactly("the SSH key from " + key);
      assertThat(plan.connections().get(0).skip()).isNull();
      assertThat(plan.connections().get(1).skip())
          .isEqualTo("its kubeconfig signs in with gke-gcloud-auth-plugin, a program on this computer");
      assertThat(plan.digest()).isNotBlank();
      assertThat(TeamsJson.MAPPER.writeValueAsString(plan)).doesNotContain(CANARY);
      // Everything going as it is shows nothing.
      assertThat(shares.transferPlan("stage-share", List.of()).connections()).isEmpty();

      // Sharing without the plan the person saw is refused; with it, the cluster is left out for good.
      String org = world.org;
      List<Shares.Invitee> bobOnly = List.of(new Shares.Invitee("bob@acme.test", false));
      assertThatThrownBy(() -> shares.create("stage-share", org, null, "Stage hosts", "copy", bobOnly, tools, null,
          "auto", null, null)).isInstanceOf(ProblemException.class).hasMessageContaining("changed while you were");
      assertThatThrownBy(() -> shares.create("stage-share", org, null, "Stage hosts", "copy", bobOnly, tools, null,
          "auto", null, null, "not-the-digest")).isInstanceOf(ProblemException.class);
      Shares.Share share = shares.create("stage-share", org, null, "Stage hosts", "copy", bobOnly, tools, null,
          "auto", null, null, plan.digest());
      assertThat(share.leftOut()).containsExactly(new Shares.Left("gke-dev",
          "its kubeconfig signs in with gke-gcloud-auth-plugin, a program on this computer"));
      assertThat(share.tools()).isEqualTo(1);
      assertThat(share.newTools()).as("the cluster's tools never wait to be shared").isEmpty();
      assertThat(TeamsJson.MAPPER.writeValueAsString(share)).doesNotContain(CANARY);

      // The recipient asks; approving names the key again, never its text.
      world.signIn(bob, "bob");
      TestCore.await(() -> host.bean(TeamEvents.class).connected() && bob.bean(TeamEvents.class).connected(),
          "both realtime channels");
      String request = TeamFixtures.accept(world, bob, "bob");
      TeamFixtures.host(world, host, bob, "bob");
      TeamActions.Described prompt = host.bean(TeamActions.class).describe(new TeamActions.Action("approve-request",
          share.id(), request, null, null, null, null, null, null));
      assertThat(prompt.text()).contains("it sends, encrypted, for their GateRook to keep: the SSH key from " + key
          + " (stage-ssh)").doesNotContain(CANARY);
      Shares.Grant grant = TeamFixtures.approve(host, share.id(), request);

      // The package arrives over the transfer session and is added: the connection works there.
      ReceivedShares received = bob.bean(ReceivedShares.class);
      TestCore.await(() -> received.list().stream().anyMatch(r -> r.id().equals(grant.id())
          && "ready".equals(r.state())), "the package to arrive");
      ObjectNode preview = received.copyPreview(grant.id());
      assertThat(preview.toString()).as("the recipient's review").doesNotContain(CANARY)
          .doesNotContain(key.toString()).doesNotContain("kubefake");
      assertThat(preview.path("connections")).singleElement().satisfies(c ->
          assertThat(c.path("needsSetup").asBoolean()).as("nothing waits for this computer").isFalse());
      assertThat(TeamsJson.MAPPER.writeValueAsString(received.list())).doesNotContain(key.toString());
      TeamCopy.Added added = received.addCopy(grant.id(), "alice-stage", preview.path("version").asLong(),
          preview.path("hash").asString());
      assertThat(added.connections()).hasSize(1);
      ConnectionConfigs.Stored copied = bob.bean(ConnectionConfigs.class).byName(added.connections().getFirst())
          .orElseThrow();
      assertThat(copied.enabled()).as("it arrived working, not as a draft").isTrue();
      JsonNode settings = copied.config().config();
      assertThat(settings.path("credentials").path("method").asString()).isEqualTo("privateKey");
      assertThat(settings.path("credentials").has("privateKeyPath")).isFalse();
      assertThat(settings.toString()).doesNotContain(key.toString());
      assertThat(settings.path("hostKeys").path("pinned").get(0).asString()).as("the sharer's pin came with it")
          .isEqualTo(PIN);
      assertThat(secret(bob, copied, "/credentials/privateKey")).as("kept in GateRook's secret storage")
          .isEqualTo(KEY);
      assertThat(bob.bean(ConnectionConfigs.class).all()).noneMatch(c -> c.config().type().equals("kubefake"));

      // The key's text went nowhere but into the sealed package.
      for (byte[] frame : air.frames) {
        assertThat(new String(frame, StandardCharsets.ISO_8859_1)).doesNotContain(CANARY);
      }
      assertThat(String.join("\n", world.relayedSignals)).doesNotContain(CANARY);
      world.pushed.values().forEach(events -> events.forEach(e -> assertThat(e.toString()).doesNotContain(CANARY)));
      byte[] sealed = bob.jdbc().queryForObject("select body from team_copy", byte[].class);
      assertThat(new String(sealed, StandardCharsets.ISO_8859_1)).doesNotContain(CANARY);
      assertThat(host.jdbc().queryForObject("select transfers from team_share where id = ?", String.class, share.id()))
          .as("the share keeps what was confirmed, never a value").contains(key.toString()).doesNotContain(CANARY);
      for (ILoggingEvent event : logs.list) {
        assertThat(event.getFormattedMessage()).doesNotContain(CANARY);
        if (event.getThrowableProxy() != null) {
          assertThat(String.valueOf(event.getThrowableProxy().getMessage())).doesNotContain(CANARY);
        }
      }

      // A package changed on the way is refused; one that names a file of the recipient's computer too.
      ShareStore store = host.bean(ShareStore.class);
      var row = store.share(share.id()).orElseThrow();
      var hostGrant = store.grantsOf(share.id()).getFirst();
      CopyPackages.Built built = host.bean(CopyPackages.class).build(row, hostGrant);
      byte[] tampered = new String(built.bytes(), StandardCharsets.UTF_8).replace(CANARY, "TAMPER7f3aKEYBODY")
          .getBytes(StandardCharsets.UTF_8);
      var bobGrant = bob.bean(ShareStore.class).grant(grant.id()).orElseThrow();
      assertThatThrownBy(() -> bob.bean(CopyPackages.class).verify(bobGrant, built.statement(), tampered))
          .isInstanceOf(ProtocolException.class).hasMessageContaining("isn't what its statement names");
      ObjectNode content = (ObjectNode) CopyPackages.content(built.bytes()).deepCopy();
      ObjectNode entry = (ObjectNode) content.path("connections").get(0);
      ((ObjectNode) entry.path("config").path("credentials")).put("method", "privateKeyFile")
          .put("privateKeyPath", "/etc/ssh/ssh_host_ed25519_key");
      ((ObjectNode) entry.path("secrets")).removeAll();
      assertThatThrownBy(() -> bob.bean(EndpointShareService.class).previewCopy(content))
          .isInstanceOf(ProblemException.class).hasMessageContaining("local files");

      // A connection that would sign in as the computer that takes it is refused before the package is kept, though
      // the source's device signed it: Vault SSH certificates of a store there, the Google sign-in of that computer.
      ObjectNode vault = (ObjectNode) CopyPackages.content(built.bytes()).deepCopy();
      ObjectNode vaultSsh = (ObjectNode) vault.path("connections").get(0);
      ((ObjectNode) vaultSsh.path("config").path("credentials")).removeAll().put("method", "vaultSshCa");
      ((ObjectNode) vaultSsh.path("secrets")).removeAll();
      var vaultPackage = signed(host, built, vault);
      assertThatThrownBy(() -> bob.bean(CopyPackages.class).verify(bobGrant, vaultPackage.getKey(),
          vaultPackage.getValue())).isInstanceOf(ProtocolException.class)
          .hasMessageContaining("SSH certificates that Vault issues to this computer");
      ObjectNode google = (ObjectNode) CopyPackages.content(built.bytes()).deepCopy();
      ObjectNode adc = (ObjectNode) google.path("connections").get(0);
      adc.put("id", "gcp-dev").put("name", "gcp-dev").put("type", "gcpfake");
      adc.putObject("config").putObject("credentials").put("source", "adc");
      ((ObjectNode) adc.path("secrets")).removeAll();
      var googlePackage = signed(host, built, google);
      assertThatThrownBy(() -> bob.bean(CopyPackages.class).verify(bobGrant, googlePackage.getKey(),
          googlePackage.getValue())).isInstanceOf(ProtocolException.class)
          .hasMessageContaining("the Google sign-in of this computer");
      // One kept from before is refused when it is added; a share file with it is reviewed as before.
      assertThatThrownBy(() -> bob.bean(EndpointShareService.class).importCopy(google, List.of("gcp-dev"), "gcp-copy",
          "test")).isInstanceOf(ProblemException.class).hasMessageContaining("the Google sign-in of this computer");
      assertThat(bob.bean(EndpointShareService.class).preview(google).path("connections")).hasSize(1);

      // Left out stays left out: no tool of it can be shared, even once it could go as it is now.
      assertThatThrownBy(() -> shares.toolChange(share.id(), List.of(new Shares.Offered("gke-dev", "kube_get",
          "READ_ONLY")))).isInstanceOf(ProblemException.class).hasMessageContaining("was left out of");
      var gkeNow = host.bean(ConnectionConfigs.class).byName("gke-dev").orElseThrow();
      connections.update("gke-dev", Env.DEV, TeamsJson.object().put("auth", "token").put("server",
          "https://gke.test:443"), gkeNow.config().version(), "test", null);
      assertThat(shares.transferPlan("stage-share", tools).connections()).as("it could go now")
          .extracting(Shares.TransferItem::connection).containsExactly("stage-ssh");
      var restricted = host.bean(RestrictedEndpoints.class).forShare(store.share(share.id()).orElseThrow())
          .orElseThrow();
      assertThat(restricted.connections()).extracting(w -> w.config().name()).containsExactly("stage-ssh");
      CopyPackages.Built again = host.bean(CopyPackages.class).build(store.share(share.id()).orElseThrow(),
          hostGrant);
      assertThat(CopyPackages.content(again.bytes()).path("connections")).extracting(c -> c.path("name").asString())
          .containsExactly("stage-ssh");
      assertThat(shares.list().getFirst().newTools()).isEmpty();

      // A key read from another file than the one confirmed isn't sent: the connection is left out, and said so.
      Path other = dir.resolve("id_other");
      Files.writeString(other, KEY.replace(CANARY, "OTHER7f3aKEYBODY01"));
      var sshNow = host.bean(ConnectionConfigs.class).byName("stage-ssh").orElseThrow();
      ObjectNode moved = (ObjectNode) sshNow.config().config().deepCopy();
      ((ObjectNode) moved.path("credentials")).put("privateKeyPath", other.toString());
      connections.update("stage-ssh", Env.DEV, moved, sshNow.config().version(), "test", null);
      assertThatThrownBy(() -> host.bean(CopyPackages.class).build(store.share(share.id()).orElseThrow(), hostGrant))
          .isInstanceOf(IllegalStateException.class);
      assertThat(shares.list().getFirst().leftOut()).extracting(Shares.Left::connection)
          .contains("gke-dev", "stage-ssh");
    } finally {
      root.detachAppender(logs);
    }
  }

  @Test
  void aHostAddedAfterSharingGetsNoConnectionThatSignsInAsTheSharersComputer() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (TeamWorld world = new TeamWorld(); TestCore alice = world.start("later-owner");
        TestCore bob = world.start("later-host"); FakeDesktop a = new FakeDesktop(alice, air, 'A');
        FakeDesktop b = new FakeDesktop(bob, air, 'B')) {
      a.attached(alice);
      b.attached(bob);
      world.signIn(alice, "alice");
      world.signIn(bob, "bob");
      world.makeClient("bob");
      for (TestCore home : List.of(alice, bob)) {
        home.bean(OrgLogs.class).sync(world.org);
      }
      // A database, and Google Cloud on the Google sign-in of Alice's computer.
      TeamFixtures.endpoint(alice, "local-data", "dev-db");
      ObjectNode google = TeamsJson.object();
      google.putObject("credentials").put("source", "adc");
      alice.bean(ConnectionService.class).create("dev-gcp", "gcpfake", Env.DEV, google, Map.of(), "test");
      alice.bean(EndpointConnections.class).add("local-data", "dev-gcp", null);
      Shares shares = alice.bean(Shares.class);
      Shares.Share root = shares.create("local-data", world.org, null, "Development", "remote", List.of(),
          List.of(new Shares.Offered("dev-db", "sql_query", "READ_ONLY"),
              new Shares.Offered("dev-gcp", "gcp_read", "READ_ONLY")), "anytime", "confirm", "host", null,
          new Distribution.Audience("people", List.of(), List.of("bob@acme.test")),
          List.of(new Distribution.Participant("alice@acme.test", "host"),
              new Distribution.Participant("bob@acme.test", "client")));

      // Bob becomes a host later: the share moves its connections now, by no plan anybody confirmed.
      Shares.Share promoted = shares.participant(root.id(), "bob@acme.test", "host", root.revision());
      assertThat(promoted.mode()).isEqualTo("copy");
      assertThat(promoted.leftOut()).containsExactly(new Shares.Left("dev-gcp",
          "it uses the Google sign-in of this computer (gcloud auth application-default login)"));
      Shares.Grant grant = TeamFixtures.approve(alice, root.id(), TeamFixtures.accept(world, bob, "bob"));
      CopyStore copies = bob.bean(CopyStore.class);
      TestCore.await(() -> copies.copy(grant.id()).isPresent(), "the host's package");
      assertThat(CopyPackages.content(copies.open(copies.copy(grant.id()).orElseThrow())).path("connections"))
          .extracting(c -> c.path("name").asString()).containsExactly("dev-db");
    }
  }

  /** {@code built} with {@code content} in its place, signed again by the device of {@code source}. */
  private static Map.Entry<Statements.Statement, byte[]> signed(TestCore source, CopyPackages.Built built,
      JsonNode content) {
    ObjectNode wrapper = (ObjectNode) TeamsJson.MAPPER.readTree(built.bytes());
    wrapper.set("content", content);
    byte[] bytes = TeamsJson.MAPPER.writeValueAsBytes(wrapper);
    ObjectNode body = TeamsJson.object();
    for (String member : List.of("share", "grant", "version")) {
      body.set(member, built.statement().payload().get(member));
    }
    body.put("hash", B64.encode(Hashes.sha256(bytes))).put("size", bytes.length);
    return Map.entry(Statements.sign(source.bean(TeamAccounts.class).key(), Statements.Type.PACKAGE,
        built.statement().org(), built.statement().team(), body, Instant.now().truncatedTo(ChronoUnit.SECONDS),
        new SecureRandom()), bytes);
  }

  private static String secret(TestCore core, ConnectionConfigs.Stored stored, String field) {
    Taint taint = new Taint();
    try (var resolver = core.bean(SecretService.class).resolver(SecretOwner.connection(stored.id()),
        stored.secretIds().keySet(), taint); var s = resolver.secret(field)) {
      return s.unsafeString();
    } catch (Exception e) {
      return null;
    } finally {
      taint.clear();
    }
  }
}
