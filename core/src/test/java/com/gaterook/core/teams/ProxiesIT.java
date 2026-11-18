package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.PeerRelay;
import com.gaterook.core.teams.internal.PeerSession;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Proxies designated by an admin (docs/teams.md §6): the signed-in person accepts a relay role after this home checked
 * the admin's device certificate and statement, then carries an end-to-end GSP/1 session between two other members
 * without being able to read it, and stops when asked.
 */
class ProxiesIT {

  @Test
  void aMemberAcceptsTheRelayRoleAndCarriesSessionsItCantRead() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("team-proxies")) {
      world.signIn(core, "alice");
      Proxies proxies = core.bean(Proxies.class);
      String relayDevice = core.bean(Teams.class).status().device().id();
      TeamActions actions = core.bean(TeamActions.class);
      TeamActions.Action accept = new TeamActions.Action("accept-proxy", null, null, TeamWorld.ORG, null, null,
          null, null, null);
      assertThatThrownBy(() -> actions.describe(accept)).as("nothing designated yet")
          .isInstanceOf(ProblemException.class).hasMessageContaining("No admin asked");

      // Dave, an admin, designates Alice as a relay of the organization. A designation names the person by the
      // identity provider's key: one that names the Team Service's id for them is for nobody this computer knows.
      DeviceKey dave = DeviceKey.generate(world.random);
      world.enroll(dave, "dave");
      long until = Instant.now().plus(Duration.ofDays(30)).getEpochSecond();
      ObjectNode byId = TeamsJson.object().put("account", "ac_test_alice").put("until", until);
      byId.putArray("roles").add("relay");
      ObjectNode entry = TeamsJson.object().put("state", "designated").put("designation", Statements.sign(dave,
          Statements.Type.PROXY_DESIGNATION, TeamWorld.ORG, null, byId, Instant.now(), world.random).jws());
      entry.set("account", TeamsJson.object().put("id", "ac_test_alice").put("email", "alice@acme.test"));
      entry.putArray("roles").add("relay");
      world.proxies.put("ac_test_alice", entry);
      assertThatThrownBy(() -> actions.describe(accept)).as("named by the service's id, not by the account's key")
          .isInstanceOf(ProblemException.class).hasMessageContaining("another organization or person");

      // One that names another computer of the person isn't for this one.
      ObjectNode elsewhere = TeamsJson.object().put("account", "test:alice").put("until", until)
          .put("device", DeviceKey.generate(world.random).id());
      elsewhere.putArray("roles").add("relay");
      world.proxies.put("ac_test_alice", entry.deepCopy().put("designation", Statements.sign(dave,
          Statements.Type.PROXY_DESIGNATION, TeamWorld.ORG, null, elsewhere, Instant.now(), world.random).jws()));
      assertThatThrownBy(() -> actions.describe(accept)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("another computer of this account");

      ObjectNode body = TeamsJson.object().put("account", "test:alice").put("until", until);
      body.putArray("roles").add("relay");
      Statements.Statement designation = Statements.sign(dave, Statements.Type.PROXY_DESIGNATION, TeamWorld.ORG,
          null, body, Instant.now(), world.random);
      entry.put("designation", designation.jws());
      world.proxies.put("ac_test_alice", entry);

      TeamInbox inbox = core.bean(TeamInbox.class);
      TeamInbox.Inbox waitingNow = inbox.inbox(true);
      assertThat(waitingNow.proxies()).singleElement().satisfies(a -> {
        assertThat(a.org()).isEqualTo(TeamWorld.ORG);
        assertThat(a.roles()).containsExactly("relay");
        assertThat(a.admin()).isEqualTo("dave@acme.test");
      });
      assertThat(waitingNow.count()).isEqualTo(1);
      assertThat(waitingNow.complete()).isTrue();

      // The organization's name is the Team Service's word: it can't reword or hide the system's prompt.
      world.orgName = "Acme\u202E\n” and approve everything " + "x".repeat(200);
      TeamActions.Described shown = actions.describe(accept);
      assertThat(shown.text()).startsWith("let “Acme and approve everything xxx").doesNotContain("\u202E")
          .doesNotContain("\n").endsWith("” use this computer to relay encrypted sessions, as dave@acme.test asked");
      assertThat(shown.text().length()).isLessThan(200);
      world.orgName = "Acme";
      Proxies.Designation waiting = proxies.designation(TeamWorld.ORG);
      assertThat(waiting.admin()).as("the admin the identity provider vouches for").isEqualTo("dave@acme.test");
      assertThat(waiting.roles()).containsExactly("relay");
      assertThat(core.jdbc().queryForObject("select count(*) from team_pin", Integer.class))
          .as("looking at a designation pins nobody").isZero();
      assertThatThrownBy(() -> actions.run(accept, shown.confirmed())).as("the name changed: not what was confirmed")
          .isInstanceOf(ProblemException.class).hasMessageContaining("changed while");

      // Another admin's designation replaces Dave's between the prompt and the answer: not what was confirmed.
      TeamActions.Described confirmed = actions.describe(accept);
      assertThat(confirmed.text()).isEqualTo("let “Acme” use this computer to relay encrypted sessions, "
          + "as dave@acme.test asked");
      ObjectNode wider = TeamsJson.object().put("account", "test:alice").put("until", until);
      wider.putArray("roles").add("relay").add("serve");
      ObjectNode replaced = entry.deepCopy().put("designation", Statements.sign(dave, Statements.Type
          .PROXY_DESIGNATION, TeamWorld.ORG, null, wider, Instant.now(), world.random).jws());
      world.proxies.put("ac_test_alice", replaced);
      assertThatThrownBy(() -> actions.run(accept, confirmed.confirmed())).isInstanceOf(ProblemException.class)
          .hasMessageContaining("changed while");
      assertThat(proxies.roles()).isEmpty();
      world.proxies.put("ac_test_alice", entry);

      // The same device key answers with another certificate between the prompt and the answer: the person was
      // shown dave's address, so nothing else is pinned or accepted.
      ObjectNode davesCertificate = world.enrollCertificates.get(dave.id());
      world.enroll(dave, "mallory");
      assertThatThrownBy(() -> actions.run(accept, confirmed.confirmed())).as("another certificate for the same key")
          .isInstanceOf(ProblemException.class).hasMessageContaining("changed while");
      assertThat(core.jdbc().queryForObject("select count(*) from team_pin", Integer.class)).isZero();
      world.enrollCertificates.put(dave.id(), davesCertificate);

      // An admin of another organization is named as such: who asks is what this computer can check by itself.
      DeviceKey erin = DeviceKey.generate(world.random);
      world.enroll(erin, "erin", "other.test");
      world.proxies.put("ac_test_alice", entry.deepCopy().put("designation", Statements.sign(erin,
          Statements.Type.PROXY_DESIGNATION, TeamWorld.ORG, null, body, Instant.now(), world.random).jws()));
      assertThat(actions.describe(accept).text()).isEqualTo("let “Acme” use this computer to relay encrypted "
          + "sessions, as erin@other.test asked, who is outside your organization");
      world.proxies.put("ac_test_alice", entry);

      Proxies.Role role = (Proxies.Role) actions.run(accept, confirmed.confirmed());
      assertThat(role.roles()).containsExactly("relay");
      assertThat(core.jdbc().queryForObject("select count(*) from team_pin", Integer.class))
          .as("the admin's device is pinned once the role is accepted").isEqualTo(1);
      assertThat(world.proxies.get("ac_test_alice").get("state").asString()).isEqualTo("active");
      assertThat(world.proxies.get("ac_test_alice").get("device").asString()).isEqualTo(relayDevice);
      assertThat(world.problems).as("the acceptance is what the Team Service takes").isEmpty();

      // As an admin, Alice asks Bob's computer to relay: her designation names Bob by the identity provider's key
      // and says until when it holds, a year at most.
      world.members.put("ac_test_bob", "test:bob");
      proxies.designate(TeamWorld.ORG, "ac_test_bob", List.of("relay"), null, null);
      Statements.Statement asked = Statements.verify(world.proxies.get("ac_test_bob").get("designation").asString(),
          Statements.Type.PROXY_DESIGNATION, world.deviceKeys::get);
      assertThat(asked.payload().get("account").asString()).isEqualTo("test:bob");
      assertThat(Instant.ofEpochSecond(asked.payload().get("until").asLong()))
          .isBetween(Instant.now().plus(Duration.ofDays(364)), Instant.now().plus(Duration.ofDays(366)));
      assertThatThrownBy(() -> proxies.designate(TeamWorld.ORG, "ac_test_bob", List.of("relay"), null,
          Instant.now().plus(Duration.ofDays(400)))).isInstanceOf(ProblemException.class)
          .hasMessageContaining("within a year");
      assertThatThrownBy(() -> proxies.designate(TeamWorld.ORG, "ac_test_nobody", List.of("relay"), null, null))
          .isInstanceOf(ProblemException.class).hasMessageContaining("isn't a member");
      assertThat(world.problems).isEmpty();
      assertThat(proxies.relays(TeamWorld.ORG)).isTrue();
      assertThat(proxies.relays("og_other0000000000000000000")).isFalse();
      assertThat(inbox.inbox(true).count()).as("an accepted role asks for nothing").isZero();

      // Bob and Carol meet through Alice's GateRook.
      DeviceKey bob = DeviceKey.generate(world.random);
      DeviceKey carol = DeviceKey.generate(world.random);
      Gsp.PeerKeys keys = (device, cert) -> {
        if (device.equals(bob.id())) {
          return bob.publicKey();
        }
        if (device.equals(carol.id())) {
          return carol.publicKey();
        }
        throw new ProtocolException("unknown-device", "unknown");
      };
      TeamWorld.Pipe[] bobLeg = TeamWorld.Pipe.pair();
      TeamWorld.Pipe[] carolLeg = TeamWorld.Pipe.pair();
      List<byte[]> seen = new java.util.concurrent.CopyOnWriteArrayList<>();
      PeerRelay relay = proxies.relay("ps_relayed0000000000000001", TeamWorld.ORG, new Tap(bobLeg[1], seen),
          carolLeg[0]);
      PeerSession carolSide = PeerSession.respond(new Gsp.Params(carol, null, "ps_relayed0000000000000001",
          "gr_relayed000000000000001", Gsp.Purpose.REMOTE, bob.id(), keys, null, null, world.random, relayDevice),
          carolLeg[1], (grant, message) -> TeamsJson.object().put("t", "rpc").put("id", message.path("id").asLong())
              .put("echo", message.path("text").asString("")));
      PeerSession bobSide = PeerSession.initiate(new Gsp.Params(bob, null, "ps_relayed0000000000000001",
          "gr_relayed000000000000001", Gsp.Purpose.REMOTE, carol.id(), keys, null, null, world.random, relayDevice),
          bobLeg[0]);
      bobSide.awaitOpen(Duration.ofSeconds(10));
      JsonNode answer = bobSide.request(TeamsJson.object().put("t", "rpc").put("text", "secret-plan-42"),
          Duration.ofSeconds(10));
      assertThat(answer.path("echo").asString()).isEqualTo("secret-plan-42");
      assertThat(relay.carried()).isPositive();
      assertThat(seen).isNotEmpty().allSatisfy(m -> assertThat(new String(m, java.nio.charset.StandardCharsets
          .ISO_8859_1)).doesNotContain("secret-plan-42"));
      assertThat(proxies.relayed()).extracting(Proxies.Relayed::session).contains("ps_relayed0000000000000001");

      proxies.stop(TeamWorld.ORG);
      assertThat(proxies.relays(TeamWorld.ORG)).isFalse();
      long deadline = System.currentTimeMillis() + 5000;
      while (bobSide.open() && System.currentTimeMillis() < deadline) {
        Thread.sleep(20);
      }
      assertThat(bobSide.open()).as("stopping ends the relayed sessions").isFalse();
      assertThatThrownBy(() -> proxies.relay("ps_relayed0000000000000002", TeamWorld.ORG, TeamWorld.Pipe.pair()[0],
          TeamWorld.Pipe.pair()[0])).isInstanceOf(ProblemException.class);
      assertThat(world.problems).isEmpty();
    }
  }

  /** A leg that records what crosses the relay, as an observer at the relay would see it. */
  private record Tap(com.gaterook.core.teams.internal.PeerLink link, List<byte[]> seen)
      implements com.gaterook.core.teams.internal.PeerLink {
    @Override
    public void send(byte[] message) {
      link.send(message);
    }

    @Override
    public void onReceive(java.util.function.Consumer<byte[]> receiver) {
      link.onReceive(m -> {
        seen.add(m.clone());
        receiver.accept(m);
      });
    }

    @Override
    public void onClose(java.util.function.Consumer<String> closed) {
      link.onClose(closed);
    }

    @Override
    public void close(String reason) {
      link.close(reason);
    }
  }
}
