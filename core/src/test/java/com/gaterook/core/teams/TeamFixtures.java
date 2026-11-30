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
    return core.bean(Shares.class).create(slug, org(core), null, title, "remote",
        List.of(new Shares.Invitee(address, false)), List.of(new Shares.Offered(connection, "sql_query", "READ_ONLY"),
            new Shares.Offered(connection, "sql_execute", "APPROVAL")), "anytime", "confirm", approvals, null);
  }

  /** Approves a request as the desktop does: what this home verified about it is what gets approved. */
  static Shares.Grant approve(TestCore core, String share, String request) {
    Shares shares = core.bean(Shares.class);
    var row = core.bean(com.gaterook.core.teams.internal.ShareStore.class).share(share).orElse(null);
    if (row != null && com.gaterook.core.teams.internal.ShareAssignments.offer(row) != null) {
      // An admin's managed share lets in the people it assigns by itself (the owner's decision of 2026-11-20): the
      // grant comes without anybody approving it. A request it doesn't settle is approved by hand below, and says why
      // when it can't be.
      shares.approveAssigned();
      long until = System.nanoTime() + java.time.Duration.ofSeconds(10).toNanos();
      while (System.nanoTime() < until) {
        var settled = shares.grantFor(share, request);
        if (settled.isPresent()) return settled.get();
        try {
          Thread.sleep(100);
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          break;
        }
      }
    }
    Shares.Request r = shares.request(share, request);
    return shares.approve(share, request, r.device(), r.email());
  }

  /** The desktop's confirmed {@code copy-host} of copy {@code grant}: the package {@code preview} shows, as {@code slug}. */
  static TeamActions.Action copyHost(String grant, String slug, tools.jackson.databind.JsonNode preview) {
    return new TeamActions.Action("copy-host", null, null, null, null, null, null, grant, null, null, null, null, null,
        null, null, null, null, new TeamActions.Copy(slug, preview.path("version").asLong(), preview.path("hash").asString()));
  }

  /** Adds a copy an admin's share gives {@code core} as a host, as the desktop does once the person confirmed. */
  static TeamCopy.Added addHostCopy(TestCore core, String grant, String slug) {
    TeamActions actions = core.bean(TeamActions.class);
    TeamActions.Action add = copyHost(grant, slug, core.bean(ReceivedShares.class).copyPreview(grant));
    return (TeamCopy.Added) actions.run(add, actions.describe(add).confirmed());
  }

  /** The one organization {@code core} follows: the default organization of the test's world. */
  static String org(TestCore core) {
    return core.bean(com.gaterook.core.teams.internal.OrgLogs.class).followed().getFirst().org();
  }

  /**
   * Makes the person {@code sub} a host of the whole organization (docs/teams.md §6): an admin's designation of the
   * computer they signed in on, with the relay and serve roles, made on {@code admin}, which {@code member} accepts
   * on that computer. A host isn't an admin: the member's computer leaves the root set first.
   */
  static void host(TeamWorld world, TestCore admin, TestCore member, String sub) {
    world.makeClient(sub);
    String org = world.org;
    admin.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(org);
    admin.bean(Proxies.class).designate(org, Organizations.memberId("test:" + sub), List.of("relay", "serve"), null,
        null, null);
    member.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(org);
    Proxies.Designation d = member.bean(Proxies.class).designation(org);
    member.bean(Proxies.class).accept(org, d.hash());
    admin.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(org);
  }

  /**
   * A team of the organization that {@code admin} creates, with the people {@code subs} in it as members: what the
   * Team page's confirmed actions sign.
   *
   * @return the team's id
   */
  static String team(TeamWorld world, TestCore admin, String name, String... subs) {
    admin.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(world.org);
    Organizations orgs = admin.bean(Organizations.class);
    String team = orgs.createTeam(world.org, name).id();
    for (String sub : subs) {
      orgs.putTeamMember(world.org, orgs.teamChange(world.org, team, Organizations.memberId("test:" + sub),
          "member"));
    }
    return team;
  }

  /** The recipient accepts the only offer it sees and confirms in the browser as {@code sub}. */
  static String accept(TeamWorld world, TestCore core, String sub) throws Exception {
    ReceivedShares received = core.bean(ReceivedShares.class);
    List<ReceivedShares.Offer> offers = received.offers();
    if (offers.size() != 1 || offers.get(0).problem() != null) {
      throw new AssertionError("Expected one acceptable offer, got " + offers);
    }
    ReceivedShares.Offer offer = offers.get(0);
    Teams.SignIn done = received.accept(offer.invitation(), offer.device(), offer.offer(), offer.certificate(), true);
    if (!"confirmed".equals(done.state())) {
      throw new AssertionError("The acceptance wasn't confirmed: " + done);
    }
    return received.list().stream().filter(r -> r.share().equals(offer.share())).findFirst().orElseThrow()
        .request();
  }
}
