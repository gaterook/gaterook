package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.core.teams.internal.PeerRelay;
import com.gaterook.core.teams.internal.PeerSession;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.time.Duration;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/**
 * Hosts and relays (docs/teams.md §6, §11): an admin's computer names one computer of a member in the organization's
 * history, only that computer accepts, and then it carries an end-to-end GSP/1 session between two other members
 * without being able to read it, and stops when asked.
 */
class ProxiesIT {

  private static TeamActions.Action host(String org, String member, List<String> roles, String device) {
    return new TeamActions.Action("org-host", null, null, org, null, null, null, null, null,
        new TeamActions.OrgChange(null, null, null, null, null, null, member, roles, device, null, null, null,
            null));
  }

  @Test
  void designatingThisAdminComputerStartsHostingWithOneConfirmation() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore admin = world.start("self-designation")) {
      world.signIn(admin, "dave");
      admin.bean(OrgLogs.class).sync(world.org);
      TeamActions actions = admin.bean(TeamActions.class);
      var action = host(world.org, Organizations.memberId("test:dave"), List.of("serve"),
          admin.bean(Teams.class).status().device().id());
      actions.run(action, actions.describe(action).confirmed());
      assertThat(admin.bean(Proxies.class).hosts(world.org, null)).isTrue();
      assertThat(admin.bean(TeamInbox.class).inbox(true).proxies()).isEmpty();
    }
  }

  @Test
  void anAdminNamesAComputerWhichAcceptsAndCarriesSessionsItCantRead() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("team-hosts");
        TestCore admin = world.start("team-hosts-admin")) {
      world.signIn(admin, "dave");
      world.signIn(core, "alice");
      world.makeClient("alice");
      String org = world.org;
      OrgLogs logs = core.bean(OrgLogs.class);
      logs.sync(org);
      Proxies proxies = core.bean(Proxies.class);
      String relayDevice = core.bean(Teams.class).status().device().id();
      TeamActions actions = core.bean(TeamActions.class);
      TeamActions davesActions = admin.bean(TeamActions.class);
      TeamActions.Action accept = new TeamActions.Action("accept-host", null, null, org, null, null, null, null,
          null);
      assertThatThrownBy(() -> actions.describe(accept)).as("nothing designated yet")
          .isInstanceOf(ProblemException.class).hasMessageContaining("No admin asked");

      // Dave, an admin, makes a computer of Alice a relay, as a confirmed action on his own computer: it verifies
      // that computer's certificate and signs a designation that names it with its key.
      String alice = Organizations.memberId("test:alice");
      admin.bean(OrgLogs.class).sync(org);
      TeamActions.Action relay = host(org, alice, List.of("relay"), null);
      TeamActions.Described asked = davesActions.describe(relay);
      assertThat(asked.text()).isEqualTo("let “Acme” relay encrypted sessions through a computer of "
          + "alice@acme.test");
      davesActions.run(relay, asked.confirmed());
      OrgState.HostRole designated = world.logs.state(org).hosts().get("test:alice");
      assertThat(designated.device()).isEqualTo(relayDevice);
      assertThat(designated.certificate()).isEqualTo(world.enrollHash(relayDevice));
      assertThat(designated.accepted()).isFalse();
      assertThat(Duration.between(java.time.Instant.now(), designated.until()).toDays()).isBetween(363L, 366L);
      // A client names nobody a host, and nobody is designated on a computer that isn't theirs.
      TeamActions.Action byClient = host(org, alice, List.of("relay"), null);
      assertThatThrownBy(() -> actions.run(byClient, actions.describe(byClient).confirmed()))
          .isInstanceOf(ProblemException.class);
      assertThatThrownBy(() -> davesActions.describe(host(org, alice, List.of("relay"),
          admin.bean(Teams.class).status().device().id()))).isInstanceOf(ProblemException.class)
          .hasMessageContaining("isn't one of their computers");

      // Alice's computer reads the history and finds the request for this very computer.
      TestCore.await(() -> logs.trusted(org).filter(s -> s.hosts().containsKey("test:alice")).isPresent(),
          "Alice's computer to hear of the designation");
      TeamInbox inbox = core.bean(TeamInbox.class);
      TeamInbox.Inbox waitingNow = inbox.inbox(true);
      assertThat(waitingNow.proxies()).singleElement().satisfies(a -> {
        assertThat(a.org()).isEqualTo(org);
        assertThat(a.roles()).containsExactly("relay");
        assertThat(a.admin()).isEqualTo("dave@acme.test");
      });
      assertThat(waitingNow.count()).isEqualTo(1);
      TeamActions.Described shown = actions.describe(accept);
      assertThat(shown.text()).isEqualTo("let “Acme” use this computer to relay encrypted sessions, as "
          + "dave@acme.test asked");
      assertThat(core.jdbc().queryForObject("select count(*) from team_pin", Integer.class))
          .as("looking at a designation pins nobody").isZero();

      // Dave's next designation replaces this one between the prompt and the answer: not what was confirmed.
      TeamActions.Action wider = host(org, alice, List.of("relay", "serve"), null);
      davesActions.run(wider, davesActions.describe(wider).confirmed());
      String replaced = world.logs.state(org).hosts().get("test:alice").designation();
      TestCore.await(() -> logs.trusted(org).map(s -> s.hosts().get("test:alice")).filter(r -> r != null
          && r.designation().equals(replaced)).isPresent(), "Alice's computer to hear of the newer designation");
      assertThatThrownBy(() -> actions.run(accept, shown.confirmed())).isInstanceOf(ProblemException.class)
          .hasMessageContaining("hanged");
      assertThat(proxies.roles()).isEmpty();
      assertThat(actions.describe(accept).text()).startsWith("make this computer a host of “Acme”: it holds "
          + "credentials admins give and serves them to clients, as dave@acme.test asked");

      // A designation of another computer of hers isn't this computer's to accept.
      DeviceKey laptop = DeviceKey.generate(world.random);
      world.enroll(laptop, "alice");
      TeamActions.Action elsewhere = host(org, alice, List.of("relay"), laptop.id());
      davesActions.run(elsewhere, davesActions.describe(elsewhere).confirmed());
      TestCore.await(() -> logs.trusted(org).map(s -> s.hosts().get("test:alice")).filter(r -> r != null
          && r.device().equals(laptop.id())).isPresent(), "Alice's computer to hear that her laptop was named");
      assertThatThrownBy(() -> actions.describe(accept)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("No admin asked");
      assertThat(inbox.inbox(true).count()).isZero();

      // Named again, this computer accepts: the acceptance is an entry only it could sign.
      davesActions.run(relay, davesActions.describe(relay).confirmed());
      TestCore.await(() -> logs.trusted(org).map(s -> s.hosts().get("test:alice")).filter(r -> r != null
          && r.device().equals(relayDevice) && !r.accepted()).isPresent(), "this computer to be named again");
      TeamActions.Described confirmed = actions.describe(accept);
      Proxies.Role role = (Proxies.Role) actions.run(accept, confirmed.confirmed());
      assertThat(role.roles()).containsExactly("relay");
      OrgState.HostRole held = world.logs.state(org).hosts().get("test:alice");
      assertThat(held.holder()).isEqualTo(relayDevice);
      assertThat(world.problems).isEmpty();
      assertThat(proxies.relays(org)).isTrue();
      assertThat(proxies.hosts(org, null)).as("a relay holds nothing and serves nothing").isFalse();
      assertThat(proxies.relays("og" + "a".repeat(23))).isFalse();
      assertThat(inbox.inbox(true).count()).as("an accepted role asks for nothing").isZero();
      assertThat(proxies.list(org)).singleElement().satisfies(p -> {
        assertThat(p.email()).isEqualTo("alice@acme.test");
        assertThat(p.device()).isEqualTo(relayDevice);
        assertThat(p.state()).isEqualTo("active");
      });
      // The admin sees her computers when choosing one: the one she was admitted from first.
      admin.bean(OrgLogs.class).sync(org);
      assertThat(admin.bean(Proxies.class).computers(org, alice)).extracting(Proxies.Computer::id)
          .containsExactly(relayDevice, laptop.id());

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
      PeerRelay carried = proxies.relay("ps_relayed0000000000000001", org, new Tap(bobLeg[1], seen), carolLeg[0]);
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
      assertThat(carried.carried()).isPositive();
      assertThat(seen).isNotEmpty().allSatisfy(m -> assertThat(new String(m, java.nio.charset.StandardCharsets
          .ISO_8859_1)).doesNotContain("secret-plan-42"));
      assertThat(proxies.relayed()).extracting(Proxies.Relayed::session).contains("ps_relayed0000000000000001");
      assertThat(carolSide.open()).isTrue();

      // She stops: her computer ends its own role in the history, and what it carried closes.
      proxies.stop(org);
      assertThat(world.logs.state(org).hosts()).doesNotContainKey("test:alice");
      assertThat(proxies.relays(org)).isFalse();
      long deadline = System.currentTimeMillis() + 5000;
      while (bobSide.open() && System.currentTimeMillis() < deadline) {
        Thread.sleep(20);
      }
      assertThat(bobSide.open()).as("stopping ends the relayed sessions").isFalse();
      assertThatThrownBy(() -> proxies.relay("ps_relayed0000000000000002", org, TeamWorld.Pipe.pair()[0],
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
