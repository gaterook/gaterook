package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.LoopbackCallback;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.net.URI;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * The recipient's side of sharing up to the grant (docs/teams.md §6): two cores, a host and a recipient, with a fake
 * identity provider and a fake Team Service between them. The recipient sees the share as the host's device signed
 * it, accepts with a certificate made for its request, and takes only an approval that the pinned host device signed
 * for that request.
 */
class ReceivedSharesIT {

  @Test
  void aPersonAcceptsAShareAndTakesTheHostsApproval() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("recv-host");
        TestCore bob = world.start("recv-bob")) {
      // Approvals are taken by asking here; what the service's events do is TeamEventsIT's.
      world.silent = true;
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "stage-share", "stage-db");
      Shares.Share share = TeamFixtures.share(host, "stage-share", "stage-db", "Stage analytics", "bob@acme.test",
          "host");
      world.signIn(bob, "bob");
      ReceivedShares received = bob.bean(ReceivedShares.class);
      String hostDevice = host.bean(Teams.class).status().device().id();
      String bobDevice = bob.bean(Teams.class).status().device().id();

      List<ReceivedShares.Offer> offers = received.offers();
      assertThat(offers).hasSize(1);
      ReceivedShares.Offer offer = offers.get(0);
      assertThat(offer.problem()).isNull();
      assertThat(offer.title()).as("the title the host's device signed").isEqualTo("Stage analytics");
      assertThat(offer.host()).as("the address the host's identity provider vouches for").isEqualTo("alice@acme.test");
      assertThat(offer.external()).isFalse();
      assertThat(offer.device()).isEqualTo(hostDevice);
      assertThat(offer.env()).isEqualTo("dev");
      assertThat(offer.mode()).isEqualTo("remote");
      assertThat(offer.approvals()).isEqualTo("host");
      assertThat(offer.address()).isEqualTo("bob@acme.test");
      assertThat(offer.securityCode()).matches("\\d{5}( \\d{5}){9}");
      assertThat(bob.jdbc().queryForObject("select count(*) from team_pin", Integer.class))
          .as("looking at offers pins nobody").isZero();
      TeamInbox.Inbox inbox = bob.bean(TeamInbox.class).inbox(true);
      assertThat(inbox.offers()).extracting(ReceivedShares.Offer::share).containsExactly(share.id());
      assertThat(inbox.count()).isEqualTo(1);

      assertThatThrownBy(() -> received.accept(offer.invitation(), bobDevice, offer.offer(), offer.certificate()))
          .as("another device than the one the person was shown").isInstanceOf(ProblemException.class)
          .hasMessageContaining("changed while you were looking");
      assertThatThrownBy(() -> received.accept(offer.invitation(), offer.device(), offer.offer(), "x".repeat(43)))
          .as("another certificate than the one shown").isInstanceOf(ProblemException.class);
      assertThatThrownBy(() -> received.accept(offer.invitation(), offer.device(), "x".repeat(43), offer.certificate()))
          .as("another offer than the one the person was shown").isInstanceOf(ProblemException.class);

      Teams.SignIn flow = received.accept(offer.invitation(), offer.device(), offer.offer(), offer.certificate());
      assertThat(flow.kind()).isEqualTo("confirm");
      assertThat(flow.state()).isEqualTo("waiting");
      URI page = URI.create(bob.bean(Teams.class).signInPage(flow.id()));
      assertThat(LoopbackCallback.query(page.getRawQuery()))
          .containsEntry("login_hint", "bob@acme.test").doesNotContainKey("prompt");
      assertThat(world.requests).as("nothing is sent before the person confirmed").isEmpty();
      Teams.SignIn done = world.confirm(bob, "bob", flow);
      assertThat(done.state()).as(String.valueOf(done.message())).isEqualTo("confirmed");
      assertThat(bob.bean(Teams.class).signedIn()).as("a confirmation signs nobody in or out").isTrue();
      assertThat(bob.bean(Teams.class).status().device().id()).isEqualTo(bobDevice);

      List<Map<String, Object>> rows = bob.jdbc().queryForList("select id, state, host_device, address from "
          + "team_request");
      assertThat(rows).hasSize(1);
      String requestId = (String) rows.get(0).get("id");
      assertThat(requestId).matches("req_[a-z0-9]{12}");
      assertThat(rows.get(0).get("state")).isEqualTo("pending");
      assertThat(rows.get(0).get("host_device")).isEqualTo(hostDevice);
      assertThat(bob.jdbc().queryForObject("select count(*) from team_pin where device_id = ? and state = 'pinned'",
          Integer.class, hostDevice)).as("accepting pins the host's device").isEqualTo(1);
      assertThat(received.offers()).as("an offer this computer asked for is no offer any more").isEmpty();
      List<ReceivedShares.Received> waiting = received.list();
      assertThat(waiting).hasSize(1);
      assertThat(waiting.get(0).state()).isEqualTo("waiting");
      assertThat(waiting.get(0).host()).isEqualTo("alice@acme.test");
      assertThatThrownBy(() -> received.accept(offer.invitation(), offer.device(), offer.offer(), offer.certificate()))
          .isInstanceOf(ProblemException.class);

      // The host verifies the request itself and sees the same security code.
      Shares shares = host.bean(Shares.class);
      Shares.Request request = shares.request(share.id(), requestId);
      assertThat(request.problem()).isNull();
      assertThat(request.email()).isEqualTo("bob@acme.test");
      assertThat(request.device()).isEqualTo(bobDevice);
      assertThat(request.external()).isFalse();
      assertThat(request.securityCode()).as("both people compare one code").isEqualTo(offer.securityCode());
      assertThat(received.sync()).as("nothing to take before the host approved").isZero();

      Shares.Grant grant = TeamFixtures.approve(host, share.id(), requestId);
      assertThat(received.sync()).isEqualTo(1);
      assertThat(received.sync()).as("an approval is taken once").isZero();
      List<ReceivedShares.Received> list = received.list();
      assertThat(list).hasSize(1);
      ReceivedShares.Received r = list.get(0);
      assertThat(r.id()).isEqualTo(grant.id());
      assertThat(r.state()).isEqualTo("added");
      assertThat(r.endpoints()).containsExactly("grshare-stage-analytics");
      assertThat(r.title()).isEqualTo("Stage analytics");
      assertThat(r.host()).isEqualTo("alice@acme.test");
      assertThat(r.approvals()).isEqualTo("host");
      assertThat(r.access()).isEqualTo("anytime");
      assertThat(r.securityCode()).isEqualTo(offer.securityCode());
      Map<String, Object> row = bob.jdbc().queryForMap("select role, state, counterpart_device, counterpart_account, "
          + "request_id, catalog_hash from team_grant where id = ?", grant.id());
      assertThat(row.get("role")).isEqualTo("recipient");
      assertThat(row.get("state")).isEqualTo("live");
      assertThat(row.get("counterpart_device")).isEqualTo(hostDevice);
      assertThat(row.get("counterpart_account")).isEqualTo("test:alice");
      assertThat(row.get("request_id")).isEqualTo(requestId);
      assertThat((String) row.get("catalog_hash")).hasSize(43);
      assertThat(bob.jdbc().queryForObject("select state from team_request where id = ?", String.class, requestId))
          .isEqualTo("approved");

      // The recipient removes the share: it ends here at once, and the host is told with a signed revocation.
      received.remove(grant.id());
      assertThat(bob.jdbc().queryForObject("select count(*) from endpoint where slug = 'grshare-stage-analytics'",
          Integer.class)).isZero();
      assertThat(received.list().get(0).state()).isEqualTo("revoked");
      assertThat(received.list().get(0).reason()).isEqualTo("removed-here");
      assertThat(world.revocations).contains(grant.id());
      Statements.Statement revocation = Statements.verify(world.revocationStatements.get(0),
          Statements.Type.REVOCATION, id -> id.equals(bobDevice) ? world.deviceKeys.get(bobDevice) : null);
      assertThat(revocation.payload().get("reason").asString()).isEqualTo("recipient-removed");
      received.forget(grant.id());
      assertThat(received.list()).isEmpty();
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void onlyAnApprovalOfThePinnedHostForThisRequestIsTaken() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("recv-forged-host");
        TestCore bob = world.start("recv-forged-bob")) {
      // Approvals are taken by asking here; what the service's events do is TeamEventsIT's.
      world.silent = true;
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "stage-share", "stage-db");
      Shares.Share share = TeamFixtures.share(host, "stage-share", "stage-db", "Stage analytics", "bob@acme.test",
          "host");
      world.signIn(bob, "bob");
      String requestId = TeamFixtures.accept(world, bob, "bob");
      ReceivedShares received = bob.bean(ReceivedShares.class);
      String bobDevice = bob.bean(Teams.class).status().device().id();
      DeviceKey alice = host.bean(TeamAccounts.class).key();

      // Signed by a device the person never saw.
      DeviceKey mallory = DeviceKey.generate(world.random);
      world.enroll(mallory, "mallory");
      world.approvals.put("gr_forged0000000000000001", approval(world.org, mallory, share.id(), requestId, "gr_forged0000000000000001",
          bobDevice, "test:bob", "bob@acme.test", b -> { }));
      assertThat(received.sync()).isZero();
      assertThat(received.list().get(0).state()).isEqualTo("waiting");
      assertThat(received.list().get(0).reason()).isEqualTo("approval-refused");
      world.approvals.clear();

      // Signed by the host, for a request nobody here made.
      world.approvals.put("gr_forged0000000000000002", approval(world.org, alice, share.id(), "req_notmine00001",
          "gr_forged0000000000000002", bobDevice, "test:bob", "bob@acme.test", b -> { }));
      assertThat(received.sync()).isZero();
      world.approvals.clear();

      // Signed by the host for this request, but for another person, with something added, or for another share.
      world.approvals.put("gr_forged0000000000000003", approval(world.org, alice, share.id(), requestId,
          "gr_forged0000000000000003", bobDevice, "test:carol", "bob@acme.test", b -> { }));
      assertThat(received.sync()).isZero();
      world.approvals.clear();
      world.approvals.put("gr_forged0000000000000004", approval(world.org, alice, share.id(), requestId,
          "gr_forged0000000000000004", bobDevice, "test:bob", "bob@acme.test", b -> b.put("extra", "x")));
      assertThat(received.sync()).isZero();
      world.approvals.clear();
      world.approvals.put("gr_forged0000000000000005", approval(world.org, alice, "sh_other00000000000000001", requestId,
          "gr_forged0000000000000005", bobDevice, "test:bob", "bob@acme.test", b -> { }));
      assertThat(received.sync()).isZero();
      world.approvals.clear();
      world.approvals.put("gr_forged0000000000000006", approval(world.org, alice, share.id(), requestId,
          "gr_forged0000000000000006", bobDevice, "test:bob", "bob@acme.test",
          b -> ((ObjectNode) b.get("terms")).put("approvals", "nobody")));
      assertThat(received.sync()).isZero();
      world.approvals.clear();
      assertThat(bob.jdbc().queryForObject("select count(*) from team_grant", Integer.class))
          .as("none of them gave a grant").isZero();

      // A request the person took back takes no approval, even the real one.
      received.dismiss(requestId);
      TeamFixtures.approve(host, share.id(), requestId);
      assertThat(received.sync()).isZero();
      assertThat(bob.jdbc().queryForObject("select count(*) from team_grant", Integer.class)).isZero();
      assertThat(received.list()).isEmpty();
    }
  }

  @Test
  void theConfirmationIsForTheSignedInAccountAndTheInvitedAddress() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("recv-who-host");
        TestCore bob = world.start("recv-who-bob")) {
      // Approvals are taken by asking here; what the service's events do is TeamEventsIT's.
      world.silent = true;
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "stage-share", "stage-db");
      TeamFixtures.share(host, "stage-share", "stage-db", "Stage analytics", "bob@acme.test", "host");
      world.signIn(bob, "bob");
      ReceivedShares received = bob.bean(ReceivedShares.class);
      ReceivedShares.Offer offer = received.offers().get(0);

      // Someone else confirms in the browser: nothing is sent, nobody is pinned.
      Teams.SignIn flow = received.accept(offer.invitation(), offer.device(), offer.offer(), offer.certificate());
      Teams.SignIn other = world.confirm(bob, "carol", flow);
      assertThat(other.state()).isEqualTo("failed");
      assertThat(other.message()).contains("another account");
      assertThat(world.requests).isEmpty();
      assertThat(bob.jdbc().queryForObject("select count(*) from team_request", Integer.class)).isZero();
      assertThat(bob.jdbc().queryForObject("select count(*) from team_pin", Integer.class)).isZero();
      assertThat(bob.bean(Teams.class).status().account().email()).isEqualTo("bob@acme.test");

      // The Team Service refuses the acceptance: the request never left, and says so.
      world.refuseAcceptance = "conflict";
      Teams.SignIn refused = world.confirm(bob, "bob", received.accept(offer.invitation(), offer.device(),
          offer.offer(), offer.certificate()));
      assertThat(refused.state()).isEqualTo("failed");
      assertThat(received.list()).extracting(ReceivedShares.Received::state).containsExactly("failed");
      assertThat(received.offers()).as("it can be accepted again").hasSize(1);
      received.dismiss(received.list().get(0).id());
      assertThat(received.list()).isEmpty();
      world.refuseAcceptance = null;

      // Declining tells the service and takes the offer away.
      received.decline(offer.invitation());
      assertThat(world.invitations.get(offer.invitation()).path("state").asString()).isEqualTo("declined");
      assertThat(received.offers()).isEmpty();
    }
  }

  @Test
  void anOfferOfSomebodyWhoMayNotShareInTheOrganizationCanOnlyBeDeclined() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("recv-role-host");
        TestCore bob = world.start("recv-role-bob")) {
      world.silent = true;
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "stage-share", "stage-db");
      TeamFixtures.share(host, "stage-share", "stage-db", "Stage analytics", "bob@acme.test", "host");
      world.signIn(bob, "bob");
      ReceivedShares received = bob.bean(ReceivedShares.class);
      com.gaterook.core.teams.internal.OrgLogs logs = bob.bean(com.gaterook.core.teams.internal.OrgLogs.class);
      logs.sync(world.org);
      assertThat(received.offers()).singleElement().satisfies(o -> assertThat(o.problem()).isNull());

      // Alice stops being an admin after she offered it. Bob's computer reads that in the organization's history:
      // what a client offers can only be declined, whatever the Team Service still lists.
      world.makeClient("alice");
      logs.sync(world.org);
      ReceivedShares.Offer offer = received.offers().getFirst();
      assertThat(offer.problem()).contains("alice@acme.test isn't an admin of Acme, and only an admin shares with "
          + "all of it").contains("can only be declined");
      assertThatThrownBy(() -> received.accept(offer.invitation(), offer.device(), offer.offer(),
          offer.certificate())).isInstanceOf(ProblemException.class);
      assertThat(bob.jdbc().queryForObject("select count(*) from team_pin", Integer.class))
          .as("nobody is pinned for an offer that can't be accepted").isZero();

      // An admin again, her offer is one to accept.
      world.logs.makeAdmin(world.org, com.gaterook.teams.protocol.OrgSigner.of(world.rootKey), "alice",
          host.bean(Teams.class).status().device().id());
      logs.sync(world.org);
      assertThat(received.offers().getFirst().problem()).isNull();
    }
  }

  @Test
  void anOfferThatDoesntVerifyIsShownAsSuch() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("recv-bad-host");
        TestCore bob = world.start("recv-bad-bob")) {
      // Approvals are taken by asking here; what the service's events do is TeamEventsIT's.
      world.silent = true;
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "stage-share", "stage-db");
      Shares.Share share = TeamFixtures.share(host, "stage-share", "stage-db", "Stage analytics", "bob@acme.test",
          "host");
      world.signIn(bob, "bob");
      ReceivedShares received = bob.bean(ReceivedShares.class);

      // The service hands out another device's certificate for the host's device: the offer names nobody.
      DeviceKey mallory = DeviceKey.generate(world.random);
      world.enroll(mallory, "mallory");
      String hostDevice = host.bean(Teams.class).status().device().id();
      ObjectNode real = world.enrollCertificates.get(hostDevice);
      world.enrollCertificates.put(hostDevice, world.enrollCertificates.get(mallory.id()));
      ReceivedShares.Offer swapped = received.offers().get(0);
      assertThat(swapped.problem()).isNotNull();
      assertThat(swapped.title()).as("nothing unverified is shown as a fact").isNull();
      assertThat(swapped.host()).isNull();
      assertThatThrownBy(() -> received.accept(swapped.invitation(), hostDevice, "x".repeat(43), swapped.certificate()))
          .isInstanceOf(ProblemException.class);
      world.enrollCertificates.put(hostDevice, real);

      // An offer of another device, put in place of the host's.
      ObjectNode body = TeamsJson.object().put("share", share.id()).put("mode", "remote").put("env", "dev")
          .put("title", "Free money").put("access", "anytime").put("updates", "confirm").put("approvals", "host")
          .put("expiresAt", Instant.now().plusSeconds(3600).getEpochSecond());
      body.putArray("invitees").addObject().put("address", "bob@acme.test").put("external", false);
      world.offers.put(share.id(), Statements.sign(mallory, Statements.Type.OFFER, world.org, null, body,
          Instant.now(), world.random).jws());
      ReceivedShares.Offer forged = received.offers().get(0);
      assertThat(forged.host()).as("mallory@acme.test is who really signed it, and is shown as that")
          .isEqualTo("mallory@acme.test");
      assertThat(forged.device()).isEqualTo(mallory.id());
      // And she is no admin of the organization: what she offers to all of it can only be declined.
      assertThat(forged.problem()).contains("mallory@acme.test isn't an admin of Acme");
    }
  }

  /** An approval as a host writes it, signed with {@code key}; {@code change} alters the body before it is signed. */
  private static String approval(String org, DeviceKey key, String share, String request, String grant, String device,
      String account, String address, java.util.function.Consumer<ObjectNode> change) {
    ObjectNode body = TeamsJson.object().put("share", share).put("request", request).put("grant", grant)
        .put("mode", "remote").put("version", 1).put("expiresAt", Instant.now().plusSeconds(86400).getEpochSecond())
        .put("catalogHash", "A".repeat(43));
    body.set("recipient", TeamsJson.object().put("account", account).put("address", address).put("device", device)
        .put("certificate", "B".repeat(43)));
    body.set("terms", TeamsJson.object().put("access", "anytime").put("approvals", "host").put("updates", "confirm"));
    change.accept(body);
    return Statements.sign(key, Statements.Type.APPROVAL, org, null, body, Instant.now(), new java.security
        .SecureRandom()).jws();
  }
}
