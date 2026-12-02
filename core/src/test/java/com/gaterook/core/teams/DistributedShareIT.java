package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.admin.AdminMvc;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.playground.PlaygroundService;
import com.gaterook.core.teams.internal.AssignedHostRoutes;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.core.teams.internal.ReceivedGrants;
import com.gaterook.core.teams.internal.ShareStore;
import com.gaterook.teams.protocol.Distribution;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class DistributedShareIT {
  @Test
  void aRemoteOnlyRootNeedsOwnerConsentBeforeCompanyAdminsCanCreateAHostCopy() throws Exception {
    try (var world = new TeamWorld(); var alice = world.start("authority-owner"); var bob = world.start("authority-admin")) {
      world.logs.checkpointTime = java.time.Instant.now().minus(java.time.Duration.ofMinutes(20));
      world.signIn(alice, "alice");
      world.signIn(bob, "bob");
      var policy = TeamsJson.object().put("version", 2);
      policy.putObject("policy").putObject("hosting").put("approval", "admins");
      world.logs.append(world.org, world.logs.sign(world.org, com.gaterook.teams.protocol.OrgOperation.Op.POLICY_SET,
          policy, com.gaterook.teams.protocol.OrgSigner.of(world.rootKey)));
      for (var home : List.of(alice, bob)) home.bean(OrgLogs.class).sync(world.org);
      TeamFixtures.endpoint(alice, "local-data", "dev-db");
      var shares = alice.bean(Shares.class);
      var people = new Distribution.Audience("people", List.of(), List.of("bob@acme.test"));
      var roles = List.of(new Distribution.Participant("alice@acme.test", "host"), new Distribution.Participant("bob@acme.test", "client"));
      var tools = List.of(new Shares.Offered("dev-db", "sql_query", "READ_ONLY"));
      var unconfirmed = new Shares.Create("local-data", world.org, null, "Development", "remote", List.of(), tools,
          "anytime", "confirm", "host", null, people, roles, true);
      assertThatThrownBy(() -> shares.createFromRenderer(unconfirmed, null)).hasMessageContaining("desktop app");
      assertThatThrownBy(() -> shares.createFromRenderer(new Shares.Create("local-data", world.org, null, "Development", "remote",
          List.of(), tools, "anytime", "confirm", "host", null, people,
          List.of(roles.getFirst(), new Distribution.Participant("bob@acme.test", "host")), false), null)).hasMessageContaining("desktop app");
      var old = shares.create("local-data", world.org, null, "Development", "remote", List.of(), tools,
          "anytime", "confirm", "host", null, people, roles);
      var admin = bob.bean(ShareRoleRequests.class);
      assertThat(bob.bean(OrgLogs.class).fresh(world.org, java.time.Duration.ofMinutes(10))).isFalse();
      assertThatThrownBy(() -> admin.submit(world.org, old.id(), "bob@acme.test", "host", old.revision()))
          .hasMessageContaining("current company history");
      world.logs.checkpointTime = null;
      bob.bean(OrgLogs.class).sync(world.org);
      var request = admin.submit(world.org, old.id(), "bob@acme.test", "host", old.revision());
      assertThat(request.state()).isEqualTo("pending");
      assertThat(alice.bean(ShareRoleRequests.class).forOwner(world.org)).extracting(ShareRoleRequests.Request::id).contains(request.id());
      var consent = shares.create("local-data", world.org, null, "Development", "remote", List.of(), tools,
          "anytime", "confirm", "host", null, people, roles, true);
      assertThat(admin.describe(world.org, consent.id()).hostExchange()).isTrue();
      long policyVersion = 2;
      for (String setting : List.of("copy", "serve")) {
        var revision = TeamsJson.object().put("version", ++policyVersion);
        var restrictive = revision.putObject("policy");
        restrictive.putObject("hosting").put("approval", "admins");
        restrictive.putObject("copy".equals(setting) ? "modes" : "proxies").putObject(setting).put("dev", "not-allowed");
        world.logs.append(world.org, world.logs.sign(world.org, com.gaterook.teams.protocol.OrgOperation.Op.POLICY_SET,
            revision, com.gaterook.teams.protocol.OrgSigner.of(world.rootKey)));
        alice.bean(OrgLogs.class).sync(world.org);
        assertThatThrownBy(() -> shares.create("local-data", world.org, null, "Development", "remote", List.of(), tools,
            "anytime", "confirm", "host", null, people, roles, true)).hasMessageContaining("cannot authorize host exchange");
        bob.bean(OrgLogs.class).sync(world.org);
        assertThatThrownBy(() -> admin.submit(world.org, consent.id(), "bob@acme.test", "host", 1, 0))
            .hasMessageContaining("does not allow an additional host");
      }
      policy.put("version", ++policyVersion);
      world.logs.append(world.org, world.logs.sign(world.org, com.gaterook.teams.protocol.OrgOperation.Op.POLICY_SET,
          policy, com.gaterook.teams.protocol.OrgSigner.of(world.rootKey)));
      bob.bean(OrgLogs.class).sync(world.org);
      assertThat(admin.submit(world.org, consent.id(), "bob@acme.test", "host", 1, 0).state()).isEqualTo("approved");
      assertThatThrownBy(() -> admin.submit(world.org, consent.id(), "alice@acme.test", "client", 1, 0)).hasMessageContaining("current");
      alice.bean(OrgLogs.class).sync(world.org);
      shares.reconcileAudience(consent.id());
      assertThat(alice.bean(com.gaterook.core.teams.internal.ShareStore.class).shares()).anyMatch(row -> {
        var body = com.gaterook.core.teams.internal.ShareAssignments.payload(row.offerJws());
        return "copy".equals(row.mode()) && body.has("hostAuthority") && !body.path("hostAuthority").has("donorGrant")
            && consent.id().equals(body.path("distribution").path("root").asString(""));
      });
    }
  }

  @Test
  void underTheDefaultPolicyOnlyTheDesktopsConfirmationMakesAManagedShare() throws Exception {
    try (var world = new TeamWorld(); var alice = world.start("managed-owner"); var bob = world.start("managed-member")) {
      world.signIn(alice, "alice");
      world.signIn(bob, "bob");
      alice.bean(OrgLogs.class).sync(world.org);
      TeamFixtures.endpoint(alice, "local-data", "dev-db");
      var shares = alice.bean(Shares.class);
      var actions = alice.bean(TeamActions.class);
      var people = new Distribution.Audience("people", List.of(), List.of("bob@acme.test"));
      var tools = List.of(new Shares.Offered("dev-db", "sql_query", "READ_ONLY"), new Shares.Offered("dev-db", "sql_execute", "BYPASS"));
      var alone = List.of(new Distribution.Participant("alice@acme.test", "host"), new Distribution.Participant("bob@acme.test", "client"));
      var hosted = List.of(new Distribution.Participant("alice@acme.test", "host"), new Distribution.Participant("bob@acme.test", "host"));
      String until = java.time.Instant.now().plus(java.time.Duration.ofDays(30)).toString();
      for (var roles : List.of(alone, hosted)) {
        var create = new Shares.Create("local-data", world.org, null, "Development", "remote", List.of(), tools,
            "anytime", "confirm", "host", until, people, roles, false);
        // The page's route lets nobody in by itself and sends no copy: the people the share lets in, and its hosts,
        // are the desktop's confirmed action, whoever the company lets approve new hosts.
        int before = shares.list().size();
        assertThatThrownBy(() -> shares.createFromRenderer(create, null)).hasMessageContaining("desktop app");
        assertThat(shares.list()).hasSize(before);
        var confirm = new TeamActions.Action("share-create-hosts", null, null, world.org, null, null, null, null,
            null, null, null, null, null, create);
        // The prompt says whom the share lets in by itself, and on what terms: the ceilings count what may run
        // without approval, whatever mode the endpoint holds the tool in now.
        var shown = actions.describe(confirm);
        assertThat(shown.text()).startsWith("share with bob@acme.test in “Acme”: 2 tools of endpoint local-data (dev) "
            + "and the endpoint's own tools, 1 without approval; they connect at any time; calls that need approval wait "
            + "for " + (roles == alone ? "you" : "their host") + "; for 30 days");
        assertThat(shown.text().contains("Vault KV")).isEqualTo(roles == hosted);
        var made = (Shares.Share) actions.run(confirm, shown.confirmed());
        assertThat(made.audience()).isEqualTo(people);
        assertThat(made.mode()).isEqualTo(roles == alone ? "remote" : "copy");
      }
    }
  }

  @Test
  void theOriginalAdministratorConfirmsTheExactAudienceAndOldGrantsEnd() throws Exception {
    try (var world = new TeamWorld(); var alice = world.start("audience-owner"); var bob = world.start("audience-client");
        var carol = world.start("audience-newcomer")) {
      world.signIn(alice, "alice");
      world.signIn(bob, "bob");
      world.signIn(carol, "carol");
      var logs = alice.bean(OrgLogs.class);
      logs.sync(world.org);
      TeamFixtures.endpoint(alice, "local-data", "dev-db");
      var shares = alice.bean(Shares.class);
      var actions = alice.bean(TeamActions.class);
      var initial = new Distribution.Audience("people", List.of(), List.of("bob@acme.test"));
      var owner = new Distribution.Participant("alice@acme.test", "host");
      var root = shares.create("local-data", world.org, null, "Development", "remote", List.of(),
          List.of(new Shares.Offered("dev-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null,
          initial, List.of(owner, new Distribution.Participant("bob@acme.test", "client")));
      var grant = TeamFixtures.approve(alice, root.id(), TeamFixtures.accept(world, bob, "bob"));
      var selected = new Distribution.Audience("people", List.of(), List.of("carol@acme.test"));
      var change = audienceChange(root.id(), 1, selected);
      var ask = actions.describe(change);
      assertThat(ask.detail()).contains("bob@acme.test", "carol@acme.test", "alice@acme.test", "hosted routes", "lease expires");
      assertThatThrownBy(() -> bob.bean(TeamActions.class).describe(change)).isInstanceOf(com.gaterook.core.platform.ProblemException.class);
      var broad = audienceChange(root.id(), 1, new Distribution.Audience("organization", List.of(), List.of()));
      assertThatThrownBy(() -> actions.run(broad, ask.confirmed())).hasMessageContaining("while you were confirming");
      var wrongTeam = audienceChange(root.id(), 1, new Distribution.Audience("teams", List.of("team_abcdefgh1234"), List.of()));
      assertThatThrownBy(() -> actions.describe(wrongTeam)).hasMessageContaining("signed team scope");
      var revised = (Shares.Share) actions.run(change, ask.confirmed());
      assertThat(revised.id()).isEqualTo(root.id());
      assertThat(revised.revision()).isEqualTo(2);
      assertThat(revised.participants()).containsExactly(owner, new Distribution.Participant("carol@acme.test", "client"));
      assertThat(revised.grants()).filteredOn(g -> g.id().equals(grant.id())).allMatch(g -> !"live".equals(g.state()));
      assertThat(world.invitations.values()).anyMatch(i -> "bob@acme.test".equals(i.path("address").asString())
          && "cancelled".equals(i.path("state").asString()));
      assertThat(world.invitation(root.id(), "carol@acme.test")).isNotBlank();
      assertThatThrownBy(() -> actions.run(change, ask.confirmed())).hasMessageContaining("latest share revision");
      var onlyOwner = audienceChange(root.id(), 2, new Distribution.Audience("people", List.of(), List.of(owner.address())));
      assertThat(((Shares.Share) actions.run(onlyOwner, actions.describe(onlyOwner).confirmed())).participants()).containsExactly(owner);
    }
  }

  /**
   * A person a managed share assigns isn't let in by itself where the company's policy asks to compare security codes
   * (always, or for a device this computer hasn't seen): the request waits for a person, whose confirmed approval asks
   * for the comparison first.
   */
  @ParameterizedTest
  @ValueSource(strings = {"always", "new-devices"})
  void aRequestWhoseCodeThePolicyComparesWaitsForAPerson(String comparison) throws Exception {
    try (var world = new TeamWorld(); var alice = world.start("code-owner-" + comparison);
        var bob = world.start("code-client-" + comparison)) {
      world.signIn(alice, "alice");
      world.signIn(bob, "bob");
      var policy = TeamsJson.object().put("version", 2);
      policy.putObject("policy").putObject("verification").putObject("code").put("dev", comparison);
      world.logs.append(world.org, world.logs.sign(world.org, com.gaterook.teams.protocol.OrgOperation.Op.POLICY_SET,
          policy, com.gaterook.teams.protocol.OrgSigner.of(world.rootKey)));
      alice.bean(OrgLogs.class).sync(world.org);
      TeamFixtures.endpoint(alice, "local-data", "dev-db");
      var shares = alice.bean(Shares.class);
      var root = shares.create("local-data", world.org, null, "Development", "remote", List.of(),
          List.of(new Shares.Offered("dev-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null,
          new Distribution.Audience("people", List.of(), List.of("bob@acme.test")),
          List.of(new Distribution.Participant("alice@acme.test", "host"), new Distribution.Participant("bob@acme.test", "client")));
      String request = TeamFixtures.accept(world, bob, "bob");
      shares.approveAssigned();
      assertThat(shares.grantFor(root.id(), request)).isEmpty();
      var waiting = shares.requests(root.id()).stream().filter(r -> r.id().equals(request)).findFirst().orElseThrow();
      assertThat(waiting.problem()).isNull();
      assertThat(waiting.newDevice()).isTrue();
      var actions = alice.bean(TeamActions.class);
      var approve = new TeamActions.Action("approve-request", root.id(), request, null, null, null, null, null, null);
      var described = actions.describe(approve);
      assertThat(described.comparison()).contains(waiting.securityCode());
      actions.run(approve, described.confirmed());
      assertThat(shares.grantFor(root.id(), request)).isPresent();
    }
  }

  private static TeamActions.Action audienceChange(String id, long revision, Distribution.Audience audience) {
    return new TeamActions.Action("share-audience", id, null, null, null, null, null, null, null, null, null,
        null, revision, null, audience);
  }

  @Test
  void aSelfHostedCompanyShareDiscoversLaterClientsWithoutSelfApproval() throws Exception {
    try (var world = new TeamWorld(); var alice = world.start("assignment-self"); var bob = world.start("assignment-later")) {
      world.signIn(alice, "alice");
      var logs = alice.bean(OrgLogs.class);
      logs.sync(world.org);
      var shares = alice.bean(Shares.class);
      TeamFixtures.endpoint(alice, "local-data", "dev-db");
      var signedRoster = logs.trusted(world.org).orElseThrow().members().values().stream()
          .map(m -> new Distribution.Participant(m.address(), m.address().equals("alice@acme.test") ? "host" : "client")).toList();
      var root = shares.create("local-data", world.org, null, "Development", "remote", List.of(),
          List.of(new Shares.Offered("dev-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null,
          new Distribution.Audience("organization", List.of(), List.of()), signedRoster);
      assertThat(root.mode()).isEqualTo("remote");
      assertThat(root.grants()).isEmpty();
      assertThat(world.invitations.values()).noneMatch(i -> i.path("address").asString().equals("alice@acme.test"));
      world.signIn(bob, "bob");
      logs.sync(world.org);
      shares.reconcileAudience(root.id());
      assertThat(world.invitation(root.id(), "bob@acme.test")).isNotBlank();
      var shown = shares.list().stream().filter(s -> s.id().equals(root.id())).findFirst().orElseThrow();
      assertThat(shown.participants()).contains(new Distribution.Participant("bob@acme.test", "client"));
      assertThat(shown.revision()).isOne();

      // How it runs is part of the signed distribution (the owner's request of 2026-11-21): asking before each use is a
      // new revision of it, which the offer carries, not a setting of this computer alone.
      var asking = shares.update(root.id(), null, "ask", null);
      assertThat(asking.revision()).isEqualTo(2);
      assertThat(asking.access()).isEqualTo("ask");
      var signed = com.gaterook.core.teams.internal.ShareAssignments.payload(alice.bean(ShareStore.class).share(root.id())
          .orElseThrow().offerJws());
      assertThat(signed.path("distribution").path("access").asString()).isEqualTo("ask");
      assertThat(signed.path("access").asString()).isEqualTo("ask");
      // A setting that is already so changes nothing.
      assertThat(shares.update(root.id(), null, "ask", null).revision()).isEqualTo(2);

      // Bob accepts the share and is let in by himself. A later revision ends his grant with a revocation Alice's
      // computer signs, so his own computer ends it too and offers him the share again; he accepts, and is let in again.
      String first = TeamFixtures.accept(world, bob, "bob");
      var grant = TeamFixtures.approve(alice, root.id(), first);
      var bobsStore = bob.bean(ShareStore.class);
      TestCore.await(() -> bob.bean(ReceivedGrants.class).usable(grant.id()).isPresent(), "Bob's grant to arrive");
      assertThat(shares.update(root.id(), null, "anytime", null).revision()).isEqualTo(3);
      TestCore.await(() -> bobsStore.grant(grant.id()).filter(g -> !"live".equals(g.state())).isPresent(),
          "Bob's computer to end the grant of the earlier revision");
      assertThat(bobsStore.grant(grant.id()).orElseThrow().endReason()).isEqualTo("share-roles-changed");
      TestCore.await(() -> bob.bean(ReceivedShares.class).offers().stream().anyMatch(o -> o.share().equals(root.id())),
          "the share to be offered to Bob again");
      String again = TeamFixtures.accept(world, bob, "bob");
      shares.approveAssigned();
      TestCore.await(() -> shares.grantFor(root.id(), again).isPresent(), "Bob to be let in again by himself");
      var regranted = shares.grantFor(root.id(), again).orElseThrow();
      TestCore.await(() -> bob.bean(ReceivedGrants.class).usable(regranted.id()).isPresent(), "Bob's new grant");
    }
  }

  /**
   * A person whose grant the administrator revoked on a company share is let in again only by a person: their next
   * request waits, and approve-request approves it.
   */
  @Test
  void aPersonWhoseGrantTheAdministratorRevokedWaitsForAPersonWhenAskingAgain() throws Exception {
    try (var world = new TeamWorld(); var alice = world.start("revoked-owner"); var bob = world.start("revoked-client")) {
      world.signIn(alice, "alice");
      world.signIn(bob, "bob");
      var logs = alice.bean(OrgLogs.class);
      logs.sync(world.org);
      TeamFixtures.endpoint(alice, "local-data", "dev-db");
      var shares = alice.bean(Shares.class);
      var roster = logs.trusted(world.org).orElseThrow().members().values().stream()
          .map(m -> new Distribution.Participant(m.address(), m.address().equals("alice@acme.test") ? "host" : "client")).toList();
      var root = shares.create("local-data", world.org, null, "Development", "remote", List.of(),
          List.of(new Shares.Offered("dev-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null,
          new Distribution.Audience("organization", List.of(), List.of()), roster);
      var grant = TeamFixtures.approve(alice, root.id(), TeamFixtures.accept(world, bob, "bob"));
      TestCore.await(() -> bob.bean(ReceivedGrants.class).usable(grant.id()).isPresent(), "Bob's grant to arrive");
      shares.revokeGrant(grant.id());
      TestCore.await(() -> bob.bean(ShareStore.class).grant(grant.id()).filter(g -> !"live".equals(g.state())).isPresent(),
          "Bob's computer to end the revoked grant");
      TestCore.await(() -> bob.bean(ReceivedShares.class).offers().stream().anyMatch(o -> o.share().equals(root.id())),
          "the share to be offered to Bob again");
      String again = TeamFixtures.accept(world, bob, "bob");
      shares.approveAssigned();
      assertThat(shares.grantFor(root.id(), again)).isEmpty();
      assertThat(shares.requests(root.id())).extracting(Shares.Request::id).contains(again);
      var actions = alice.bean(TeamActions.class);
      var approve = new TeamActions.Action("approve-request", root.id(), again, null, null, null, null, null, null);
      actions.run(approve, actions.describe(approve).confirmed());
      assertThat(shares.grantFor(root.id(), again)).isPresent();
    }
  }

  @Test
  void adoptsAnExistingAdminShareAtItsFirstConfirmedRoleChange() throws Exception {
    try (var world = new TeamWorld(); var alice = world.start("assignment-adoption"); var bob = world.start("assignment-adoptee")) {
      world.signIn(alice, "alice");
      world.signIn(bob, "bob");
      alice.bean(OrgLogs.class).sync(world.org);
      TeamFixtures.endpoint(alice, "local-data", "dev-db");
      var shares = alice.bean(Shares.class);
      var legacy = shares.create("local-data", world.org, null, "Development", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false)), List.of(new Shares.Offered("dev-db", "sql_query", "READ_ONLY")),
          "anytime", "confirm", "host", null);
      assertThat(legacy.revision()).isZero();
      assertThat(legacy.participants()).contains(new Distribution.Participant("alice@acme.test", "host"));
      world.offerUpdateStatus = 403;
      assertThatThrownBy(() -> shares.participant(legacy.id(), "bob@acme.test", "host", 0))
          .isInstanceOf(com.gaterook.core.platform.ProblemException.class);
      assertThat(shares.list().stream().filter(s -> s.id().equals(legacy.id())).findFirst().orElseThrow().revision()).isZero();
      world.offerUpdateStatus = 503;
      var queued = shares.participant(legacy.id(), "bob@acme.test", "host", 0);
      assertThat(queued.deliveryPending()).isTrue();
      world.offerUpdateStatus = 403;
      org.springframework.test.util.ReflectionTestUtils.invokeMethod(
          alice.bean(com.gaterook.core.teams.internal.Revocations.class), "retry");
      var refused = shares.list().stream().filter(s -> s.id().equals(legacy.id())).findFirst().orElseThrow();
      assertThat(refused.deliveryRejected()).isTrue();
      assertThat(refused.deliveryPending()).isFalse();
      assertThat(refused.revision()).isZero();
      world.offerUpdateStatus = 0;
      var adopted = shares.participant(legacy.id(), "bob@acme.test", "host", 0);
      assertThat(adopted.id()).isEqualTo(legacy.id());
      assertThat(adopted.revision()).isOne();
      assertThat(adopted.mode()).isEqualTo("copy");
      assertThat(adopted.deliveryPending()).isFalse();
      assertThat(adopted.participants()).contains(new Distribution.Participant("bob@acme.test", "host"));
    }
  }

  @Test
  void aSecondAdministratorCanDemoteButOnlyTheSourceConfirmsAPromotion() throws Exception {
    try (var world = new TeamWorld(); var alice = world.start("assignment-owner"); var bob = world.start("assignment-admin-two")) {
      world.signIn(alice, "alice");
      world.signIn(bob, "bob");
      alice.bean(OrgLogs.class).sync(world.org);
      bob.bean(OrgLogs.class).sync(world.org);
      TeamFixtures.endpoint(alice, "local-data", "dev-db");
      var shares = alice.bean(Shares.class);
      var root = shares.create("local-data", world.org, null, "Development", "remote", List.of(),
          List.of(new Shares.Offered("dev-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null,
          new Distribution.Audience("people", List.of(), List.of("bob@acme.test")),
          List.of(new Distribution.Participant("alice@acme.test", "host"), new Distribution.Participant("bob@acme.test", "client")));
      var author = alice.bean(ShareRoleRequests.class);
      var other = bob.bean(ShareRoleRequests.class);
      assertThat(other.describe(world.org, root.id()).ownedHere()).isFalse();
      assertThatThrownBy(() -> other.submit(world.org, root.id(), "alice@acme.test", "client", 1)).hasMessageContaining("one host");
      var proposal = other.submit(world.org, root.id(), "bob@acme.test", "host", 1);
      assertThat(author.forOwner(world.org)).extracting(ShareRoleRequests.Request::id).contains(proposal.id());
      assertThat(other.forOwner(world.org)).isEmpty();
      author.decline(world.org, proposal.id());
      assertThat(author.forOwner(world.org)).isEmpty();
      proposal = other.submit(world.org, root.id(), "bob@acme.test", "host", 1);
      assertThat(author.approve(world.org, proposal.id()).revision()).isEqualTo(2);
      var demotion = other.submit(world.org, root.id(), "bob@acme.test", "client", 2);
      var real = world.roleRequests.get(demotion.id());
      var altered = real.deepCopy().put("address", "alice@acme.test");
      world.roleRequests.put(demotion.id(), altered);
      assertThat(author.list(world.org)).isEmpty();
      world.roleRequests.put(demotion.id(), real);
      org.springframework.test.util.ReflectionTestUtils.invokeMethod(author, "reconcile");
      assertThat(shares.list().stream().filter(s -> root.id().equals(s.id())).findFirst().orElseThrow().participants())
          .contains(new Distribution.Participant("bob@acme.test", "client"));
      assertThat(author.forOwner(world.org)).isEmpty();
    }
  }

  @Test
  void aSignedDemotionStopsTheDelegatedComputerWhileTheSourceIsOffline() throws Exception {
    var air = new FakeDesktop.Air();
    try (var world = new TeamWorld(); var source = world.start("offline-role-source");
        var host = world.start("offline-role-host"); var admin = world.start("offline-role-admin");
        var a = new FakeDesktop(source, air, 'A'); var b = new FakeDesktop(host, air, 'B')) {
      a.attached(source);
      b.attached(host);
      world.signIn(source, "alice");
      world.signIn(host, "bob");
      world.signIn(admin, "carol");
      world.makeClient("bob");
      for (var home : List.of(source, host, admin)) home.bean(OrgLogs.class).sync(world.org);
      TeamFixtures.endpoint(source, "local-data", "dev-db");
      var shares = source.bean(Shares.class);
      var root = shares.create("local-data", world.org, null, "Development", "remote", List.of(),
          List.of(new Shares.Offered("dev-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null,
          new Distribution.Audience("people", List.of(), List.of("bob@acme.test", "carol@acme.test")),
          List.of(new Distribution.Participant("alice@acme.test", "host"), new Distribution.Participant("bob@acme.test", "host"),
              new Distribution.Participant("carol@acme.test", "client")));
      var grant = TeamFixtures.approve(source, root.id(), TeamFixtures.accept(world, host, "bob"));
      var received = host.bean(ReceivedShares.class);
      TestCore.await(() -> received.list().stream().anyMatch(r -> r.id().equals(grant.id()) && r.copy() != null),
          "the sealed host copy");
      source.bean(ShareRoleRequests.class).destroy();
      var adminRoles = admin.bean(ShareRoleRequests.class);
      var change = adminRoles.submit(world.org, root.id(), "bob@acme.test", "client", 1);
      var row = world.roleRequests.get(change.id());
      var hostRoles = host.bean(ShareRoleRequests.class);
      org.springframework.test.util.ReflectionTestUtils.invokeMethod(hostRoles, "receivedDemotion", world.org,
          row.deepCopy().put("id", "different-signature-id"));
      assertThat(host.bean(ShareStore.class).grant(grant.id()).orElseThrow().state()).isEqualTo("live");
      org.springframework.test.util.ReflectionTestUtils.invokeMethod(hostRoles, "reconcile");
      assertThat(host.bean(ShareStore.class).grant(grant.id()).orElseThrow().state()).isEqualTo("revoked");
      assertThat(shares.list().stream().filter(s -> s.id().equals(root.id())).findFirst().orElseThrow().revision()).isOne();
    }
  }

  @Test
  void anAssignedHostServesExactlyItsCopyWithoutAnOrganizationHostRole() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (var world = new TeamWorld(); var alice = world.start("assignment-admin");
        var bob = world.start("assignment-host"); var carol = world.start("assignment-client");
        var a = new FakeDesktop(alice, air, 'A'); var b = new FakeDesktop(bob, air, 'B');
        var c = new FakeDesktop(carol, air, 'C')) {
      a.attached(alice);
      b.attached(bob);
      c.attached(carol);
      world.signIn(alice, "alice");
      world.signIn(bob, "bob");
      world.signIn(carol, "carol");
      world.makeClient("bob");
      world.makeClient("carol");
      for (var home : List.of(alice, bob, carol)) home.bean(OrgLogs.class).sync(world.org);
      var shares = alice.bean(Shares.class);
      TeamFixtures.endpoint(alice, "shared-data", "dev-db");
      var audience = new Distribution.Audience("people", List.of(), List.of("bob@acme.test", "carol@acme.test"));
      var participants = List.of(new Distribution.Participant("alice@acme.test", "client"),
          new Distribution.Participant("bob@acme.test", "host"), new Distribution.Participant("carol@acme.test", "client"));
      var root = shares.create("shared-data", world.org, null, "Development", "remote", List.of(),
          List.of(new Shares.Offered("dev-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null,
          audience, participants);
      assertThat(root.mode()).isEqualTo("copy");
      assertThat(root.revision()).isEqualTo(1);
      assertThat(world.invitations.values()).allSatisfy(i -> assertThat(i.path("address").asString()).isEqualTo("bob@acme.test"));
      String request = TeamFixtures.accept(world, bob, "bob");
      var grant = TeamFixtures.approve(alice, root.id(), request);
      var received = bob.bean(ReceivedShares.class);
      TestCore.await(() -> received.list().stream().anyMatch(r -> r.id().equals(grant.id())
          && r.copy() != null && "ready".equals(r.state())), "the copy to arrive");
      // Added, the copy serves Alice's share to its people from Bob's computer: the page's route doesn't add it, and
      // until the desktop's confirmation does, no route is published from here.
      var preview = received.copyPreview(grant.id());
      var page = new AdminMvc(bob.context(), bob.bean(LocalListener.class).port());
      var refused = page.expect(422, HttpMethod.POST, "/api/teams/received/" + grant.id() + "/copy", TeamsJson.object()
          .put("endpoint", "assigned-data").put("version", preview.path("version").asLong())
          .put("hash", preview.path("hash").asString()).toString());
      assertThat(refused.path("title").asString("")).isEqualTo("Confirm in the desktop app");
      var routes = bob.bean(AssignedHostRoutes.class);
      org.springframework.test.util.ReflectionTestUtils.invokeMethod(routes, "reconcile");
      assertThat(bob.bean(Shares.class).list()).noneMatch(s -> root.id().equals(s.root()));
      var actions = bob.bean(TeamActions.class);
      var add = TeamFixtures.copyHost(grant.id(), "assigned-data", preview);
      var asked = actions.describe(add);
      assertThat(asked.text()).isEqualTo("serve “Development” (dev) from this computer as endpoint assigned-data: its 1 "
          + "tool runs here for 2 people of “Acme”, from this computer's network; reads of 1 run without approval");
      actions.run(add, asked.confirmed());
      org.springframework.test.util.ReflectionTestUtils.invokeMethod(routes, "reconcile");
      assertThat(bob.bean(Shares.class).list()).anyMatch(s -> root.id().equals(s.root()) && "remote".equals(s.mode()));
      var held = bob.bean(ShareStore.class).grant(grant.id()).orElseThrow();
      var plan = bob.bean(ReceivedGrants.class).distribution(held);
      String endpoint = received.list().stream().filter(r -> r.id().equals(grant.id())).findFirst().orElseThrow().copy().endpoint();
      var child = bob.bean(Shares.class).publishAssignedRoute(endpoint, world.org, root.id(), grant.id(), plan, held.expiresAt());
      assertThat(child.root()).isEqualTo(root.id());
      assertThat(child.mode()).isEqualTo("remote");
      assertThat(child.tools()).isPositive();
      var carolsRequest = TeamFixtures.accept(world, carol, "carol");
      var remote = TeamFixtures.approve(bob, child.id(), carolsRequest);
      TestCore.await(() -> carol.bean(ReceivedGrants.class).usable(remote.id()).isPresent(), "the delegated remote grant");
      TeamFixtures.emptyEndpoint(carol, "caller");
      assertThat(carol.bean(ReceivedShares.class).use(remote.id(), "caller", "dev_").tools()).isPositive();
      String connection = bob.bean(EndpointSnapshotService.class).bySlug(endpoint).orElseThrow().connections().getFirst().config().name();
      String tool = carol.bean(EndpointSnapshotService.class).bySlug("caller").orElseThrow().pairs().stream()
          .map(p -> p.tool().name()).filter(n -> n.endsWith("sql_query")).findFirst().orElseThrow();
      var result = carol.bean(PlaygroundService.class).call("caller", tool,
          TeamsJson.object().put("host_connection", connection).put("sql", "select 1"), PlaygroundService.LEGACY);
      assertThat(result.isError()).as(result.text()).isFalse();
      assertThat(carol.jdbc().queryForObject("select count(*) from team_copy", Integer.class)).isZero();
      // Bob serves Alice's share and approves its calls, and changes nothing of it (the owner's decision of
      // 2026-11-20): not its settings, its state, its tools or who uses it.
      var bobs = bob.bean(Shares.class);
      String admins = "“Development” is an admin's share that this computer serves";
      assertThatThrownBy(() -> bobs.update(child.id(), null, "ask", null)).hasMessageContaining(admins);
      assertThatThrownBy(() -> bobs.update(child.id(), null, null, "auto")).hasMessageContaining(admins);
      assertThatThrownBy(() -> bobs.pause(child.id())).hasMessageContaining(admins);
      assertThatThrownBy(() -> bobs.revoke(child.id())).hasMessageContaining(admins);
      assertThatThrownBy(() -> bobs.revokeGrant(remote.id())).hasMessageContaining(admins);
      assertThatThrownBy(() -> bobs.shareNewTools(child.id(), List.of())).hasMessageContaining(admins);
      assertThatThrownBy(() -> bobs.requireChangeable(child.id())).hasMessageContaining(admins);
      assertThat(bob.bean(ShareStore.class).share(child.id()).orElseThrow().state()).isEqualTo("active");
      assertThat(carol.bean(ReceivedGrants.class).usable(remote.id())).isPresent();
      var sourceStore = alice.bean(ShareStore.class);
      var lease = alice.bean(com.gaterook.core.teams.internal.CopyLeases.class);
      var sourceGrant = sourceStore.grant(grant.id()).orElseThrow();
      var sourceShare = sourceStore.share(root.id()).orElseThrow();
      TestCore.await(() -> sourceStore.grant(grant.id()).orElseThrow().deliveredVersion() != null, "the host's delivery receipt");
      assertThat(lease.issue(sourceShare, sourceGrant)).isTrue();
      TeamFixtures.mode(alice, "shared-data", "dev-db", "sql_query", com.gaterook.connector.api.ToolDefinition.Mode.OFF);
      assertThat(lease.issue(sourceShare, sourceGrant)).as("a removed tool cannot renew an old credential package").isFalse();
      TeamFixtures.mode(alice, "shared-data", "dev-db", "sql_query", com.gaterook.connector.api.ToolDefinition.Mode.READ_ONLY);
      assertThatThrownBy(() -> shares.participant(root.id(), "bob@acme.test", "client", 1))
          .hasMessageContaining("at least one host");
      var revised = shares.participant(root.id(), "alice@acme.test", "host", 1);
      assertThat(revised.revision()).isEqualTo(2);
      assertThatThrownBy(() -> shares.participant(root.id(), "bob@acme.test", "client", 1)).hasMessageContaining("latest");
      assertThat(shares.list().stream().filter(s -> s.id().equals(root.id())).findFirst().orElseThrow().grants())
          .noneMatch(g -> "live".equals(g.state()));
    }
  }
}
