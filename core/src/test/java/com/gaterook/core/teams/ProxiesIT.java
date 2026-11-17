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
      assertThatThrownBy(() -> proxies.accept(TeamWorld.ORG)).as("nothing designated yet")
          .isInstanceOf(ProblemException.class);

      // Dave, an admin, designates Alice as a relay of the organization.
      DeviceKey dave = DeviceKey.generate(world.random);
      world.enroll(dave, "dave");
      ObjectNode body = TeamsJson.object().put("account", "ac_test_alice");
      body.putArray("roles").add("relay");
      Statements.Statement designation = Statements.sign(dave, Statements.Type.PROXY_DESIGNATION, TeamWorld.ORG,
          null, body, Instant.now(), world.random);
      ObjectNode entry = TeamsJson.object().put("state", "designated").put("designation", designation.jws());
      entry.set("account", TeamsJson.object().put("id", "ac_test_alice").put("email", "alice@acme.test"));
      entry.putArray("roles").add("relay");
      world.proxies.put("ac_test_alice", entry);

      Proxies.Role role = proxies.accept(TeamWorld.ORG);
      assertThat(role.roles()).containsExactly("relay");
      assertThat(world.proxies.get("ac_test_alice").get("state").asString()).isEqualTo("active");
      assertThat(world.proxies.get("ac_test_alice").get("device").asString()).isEqualTo(relayDevice);
      assertThat(proxies.relays(TeamWorld.ORG)).isTrue();
      assertThat(proxies.relays("og_other0000000000000000000")).isFalse();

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
