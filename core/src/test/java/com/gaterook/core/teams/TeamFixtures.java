package com.gaterook.core.teams;

import com.gaterook.connector.api.Env;
import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.core.endpoints.EndpointConnections;
import com.gaterook.core.endpoints.EndpointService;
import com.gaterook.core.endpoints.EndpointSnapshot;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.endpoints.EndpointTools;
import com.gaterook.testfixtures.TestCore;
import java.util.List;

/** What the tests of team sharing set up again and again: an endpoint to share, a share of it, an approval. */
final class TeamFixtures {

  private TeamFixtures() {}

  /** A dev endpoint {@code slug} with one fake SQL connection, whose waiting approvals answer with a handle. */
  static void endpoint(TestCore core, String slug, String connection) {
    endpoint(core, slug, connection, Env.DEV);
  }

  static void endpoint(TestCore core, String slug, String connection, Env env) {
    core.connection(connection, "pgfake", env, "db.test");
    EndpointService endpoints = core.bean(EndpointService.class);
    endpoints.create(slug, null, EndpointService.StartFrom.EMPTY, null);
    core.bean(EndpointConnections.class).add(slug, connection, null);
    // Answers come back at once: a waiting approval returns its handle instead of holding the call.
    endpoints.updateSettings(slug, new EndpointService.SettingsUpdate(null, null, null, null, null,
        TestCore.json("{\"firstWaitSeconds\":0}"), null), endpoints.get(slug).version(), "test");
  }

  /** An empty endpoint to which received tools are added. */
  static void emptyEndpoint(TestCore core, String slug) {
    EndpointService endpoints = core.bean(EndpointService.class);
    endpoints.create(slug, null, EndpointService.StartFrom.EMPTY, null);
    endpoints.updateSettings(slug, new EndpointService.SettingsUpdate(null, null, null, null, null,
        TestCore.json("{\"firstWaitSeconds\":0}"), null), endpoints.get(slug).version(), "test");
  }

  static void mode(TestCore core, String slug, String connection, String tool, Mode mode) {
    EndpointSnapshot s = core.bean(EndpointSnapshotService.class).bySlug(slug).orElseThrow();
    EndpointSnapshot.Pair pair = s.pairs().stream().filter(p -> p.connectionName().equals(connection)
        && p.tool().name().equals(tool)).findFirst().orElseThrow();
    core.bean(EndpointTools.class).setMode(slug, pair.toolKey(), connection, mode, null, null, pair.rowVersion(),
        "test");
  }

  /** Shares {@code sql_query} (Read only) and {@code sql_execute} (Approval) of {@code slug} with {@code address}. */
  static Shares.Share share(TestCore core, String slug, String connection, String title, String address,
      String approvals) {
    return core.bean(Shares.class).create(slug, TeamWorld.ORG, null, title, "remote",
        List.of(new Shares.Invitee(address, false)), List.of(new Shares.Offered(connection, "sql_query", "READ_ONLY"),
            new Shares.Offered(connection, "sql_execute", "APPROVAL")), "anytime", "confirm", approvals, null);
  }

  /** Approves a request as the desktop does: what this home verified about it is what gets approved. */
  static Shares.Grant approve(TestCore core, String share, String request) {
    Shares shares = core.bean(Shares.class);
    Shares.Request r = shares.request(share, request);
    return shares.approve(share, request, r.device(), r.email());
  }

  /**
   * Makes the person {@code sub} a host of the whole organization (docs/teams.md §6): an admin's designation with the
   * relay and serve roles, made on {@code admin}, which {@code member} accepts.
   */
  static void host(TeamWorld world, TestCore admin, TestCore member, String sub) {
    String account = "ac_test_" + sub;
    world.members.put(account, "test:" + sub);
    admin.bean(Proxies.class).designate(TeamWorld.ORG, account, List.of("relay", "serve"), null, null);
    Proxies.Designation d = member.bean(Proxies.class).designation(TeamWorld.ORG);
    member.bean(Proxies.class).accept(TeamWorld.ORG, d.hash(), d.certificate());
  }

  /** The recipient accepts the only offer it sees and confirms in the browser as {@code sub}. */
  static String accept(TeamWorld world, TestCore core, String sub) throws Exception {
    ReceivedShares received = core.bean(ReceivedShares.class);
    List<ReceivedShares.Offer> offers = received.offers();
    if (offers.size() != 1 || offers.get(0).problem() != null) {
      throw new AssertionError("Expected one acceptable offer, got " + offers);
    }
    ReceivedShares.Offer offer = offers.get(0);
    Teams.SignIn flow = received.accept(offer.invitation(), offer.device(), offer.offer(), offer.certificate());
    Teams.SignIn done = world.confirm(core, sub, flow);
    if (!"confirmed".equals(done.state())) {
      throw new AssertionError("The acceptance wasn't confirmed: " + done);
    }
    return received.list().stream().filter(r -> r.share().equals(offer.share())).findFirst().orElseThrow()
        .request();
  }
}
