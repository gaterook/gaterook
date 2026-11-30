package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.admin.AdminMvc;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.teams.protocol.OrgRecovery;
import com.gaterook.teams.protocol.OrgSigner;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Organizations administered from the app (docs/teams.md §6, §11): every change is an operation this computer signs,
 * every view is read from the history this computer verified, and the Team Service adds nobody and promotes nobody.
 */
class OrganizationsIT {

  private static Organizations.Member member(Organizations.Org org, String address) {
    return org.members().stream().filter(m -> m.person().email().equals(address)).findFirst().orElseThrow();
  }

  @Test
  void aCompanyIsMadeAndPeopleJoinThroughInvitationsAnAdminsComputerCompletes() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore admin = world.start("orgs-admin");
        TestCore joiner = world.start("orgs-joiner")) {
      world.joinOnSignIn = false;
      world.signIn(admin, "alice");
      Organizations alices = admin.bean(Organizations.class);
      String alicesDevice = admin.bean(Teams.class).status().device().id();

      // Alice makes a company with a recovery code. Her computer signs the genesis and is its only admin; the code
      // is answered this once, and only its public key is anywhere.
      Organizations.Created made = alices.create("Acme", "company", true);
      Organizations.Org org = made.org();
      assertThat(OrgRecovery.isCode(made.recoveryCode())).isTrue();
      assertThat(org.followed()).isTrue();
      assertThat(org.kind()).isEqualTo("company");
      assertThat(org.role()).isEqualTo("admin");
      assertThat(org.access()).isEqualTo("admin");
      assertThat(org.key().companyCode()).matches("(\\d{5} ){4}\\d{5}");
      assertThat(org.key().threshold()).isEqualTo(1);
      assertThat(org.key().recovery()).isTrue();
      assertThat(org.key().signsHere()).isTrue();
      assertThat(org.key().namedHere()).isTrue();
      assertThat(org.key().admins()).singleElement().satisfies(s -> {
        assertThat(s.device()).isEqualTo(alicesDevice);
        assertThat(s.address()).isEqualTo("alice@acme.test");
        assertThat(s.thisComputer()).isTrue();
      });
      assertThat(org.sources()).singleElement().satisfies(s -> assertThat(s.domain()).isEqualTo("acme.test"));
      assertThat(world.logs.state(org.id()).roots()).containsKey(OrgRecovery.signer(made.recoveryCode()).id());
      assertThat(alices.list()).extracting(Organizations.Org::id).contains(org.id());

      // She invites Bob. The invitation is a signed entry, and it waits.
      alices.invite(org.id(), List.of("Bob@acme.test"), null);
      assertThat(alices.get(org.id()).invitations()).singleElement().satisfies(w -> {
        assertThat(w.address()).isEqualTo("bob@acme.test");
        assertThat(w.external()).isFalse();
        assertThat(w.invitedBy()).isEqualTo("alice@acme.test");
      });

      // A request that would go past the member limit is refused as a whole: an invitation holds a place, and none
      // of a refused request is signed.
      assertThatThrownBy(() -> alices.invite(org.id(), List.of("c1@acme.test", "c2@acme.test", "c3@acme.test",
          "c4@acme.test"), null)).isInstanceOf(ProblemException.class).hasMessageContaining("as many members as it may");
      assertThat(world.logs.state(org.id()).invitations()).hasSize(1);

      // Bob's computer sees the invitation. Before he accepts, it shows who administers the company, from the root
      // entries it checked itself, and the company code Alice can read to him.
      world.signIn(joiner, "bob");
      Organizations bobs = joiner.bean(Organizations.class);
      String bobsDevice = joiner.bean(Teams.class).status().device().id();
      Organizations.Invitation invitation = bobs.invitations().getFirst();
      assertThat(invitation.org()).isEqualTo(org.id());
      Organizations.FirstContact seen = bobs.firstContact(org.id());
      assertThat(seen.companyCode()).isEqualTo(org.key().companyCode());
      assertThat(seen.name()).isEqualTo("Acme");
      assertThat(seen.admins()).singleElement().satisfies(a -> {
        assertThat(a.address()).isEqualTo("alice@acme.test");
        assertThat(a.organization()).isEqualTo("acme.test");
        assertThat(a.verified()).as("Alice's certificate verifies with the identity provider's keys").isTrue();
      });
      assertThat(bobs.get(org.id()).followed()).isFalse();

      // Accepting names the first entry he was shown: another one is refused and pins nothing.
      assertThatThrownBy(() -> bobs.accept(invitation.id(), org.id(), "A".repeat(43)))
          .isInstanceOf(ProblemException.class).hasMessageContaining("another company code");
      assertThat(joiner.bean(com.gaterook.core.teams.internal.OrgLogs.class).pinned(org.id())).isFalse();

      // He accepts on this computer. Nobody is a member by the service's word: an admin's computer verifies his
      // certificate for the invited address and signs the member.add that names the computer he asked from.
      bobs.accept(invitation.id(), org.id(), seen.genesis());
      TestCore.await(() -> world.logs.state(org.id()).member("test:bob"), "Alice's computer admits Bob");
      OrgState state = world.logs.state(org.id());
      assertThat(state.members().get("test:bob").device()).isEqualTo(bobsDevice);
      assertThat(state.members().get("test:bob").how()).isEqualTo("invite");
      assertThat(state.invitations()).isEmpty();
      // Bob's computer reads the history it pinned and finds himself in it, as a client.
      TestCore.await(() -> bobs.get(org.id()).followed() && "member".equals(bobs.get(org.id()).role()),
          "Bob's computer verifies the company's history");
      Organizations.Org asBob = bobs.get(org.id());
      assertThat(asBob.access()).isEqualTo("client");
      assertThat(asBob.key().signsHere()).isFalse();
      assertThat(asBob.key().namedHere()).isTrue();
      assertThat(asBob.key().companyCode()).isEqualTo(org.key().companyCode());

      // The admin sees display fields from the directory across computers. A regular member cannot read it.
      var listing = world.logs.org(org.id()).shareDirectory;
      var elsewhere = TeamsJson.object().put("id", "sh_remote").put("root", "sh_root").put("org", org.id())
          .put("title", "Remote reports").put("env", "dev").put("mode", "remote").put("state", "active")
          .put("offer", "unexposed-proof");
      elsewhere.putObject("source").put("name", "Remote host").put("email", "host@acme.test").put("device", "unexposed-device");
      elsewhere.putArray("participants").addObject().put("address", "host@acme.test").put("role", "host");
      elsewhere.putArray("recipients").addObject().put("address", "bob@acme.test").put("state", "granted");
      listing.add(elsewhere);
      listing.add(elsewhere.deepCopy().put("org", "other").put("title", "unexposed-other-company"));
      String directory = "/api/orgs/" + org.id() + "/shares";
      var response = new AdminMvc(admin.context(), admin.bean(LocalListener.class).port()).get(directory);
      assertThat(response.status()).isEqualTo(200);
      assertThat(response.body()).contains("sh_root", "Remote reports", "host@acme.test", "bob@acme.test", "granted")
          .doesNotContain("unexposed");
      assertThat(new AdminMvc(joiner.context(), joiner.bean(LocalListener.class).port()).get(directory).status()).isEqualTo(404);

      // Teams, by signed operations; a plain member signs none of them. Putting somebody in a team gives them what
      // the team is given: a confirmed action, which the page's own route refuses.
      Organizations.Team team = alices.createTeam(org.id(), "Platform");
      String bob = member(alices.get(org.id()), "bob@acme.test").person().id();
      assertThatThrownBy(() -> alices.setTeamMember(org.id(), team.id(), bob, "member"))
          .isInstanceOf(ProblemException.class).hasMessageContaining("confirmed in the GateRook desktop app");
      TeamActions actions = admin.bean(TeamActions.class);
      TeamActions.Action adding = new TeamActions.Action("org-widen", null, null, org.id(), null, null, null, null,
          null, new TeamActions.OrgChange("team", null, null, null, null, team.id(), bob, null, null, null, null, null,
              null));
      actions.run(adding, actions.describe(adding).confirmed());
      assertThatThrownBy(() -> bobs.createTeam(org.id(), "Shadow")).isInstanceOf(ProblemException.class)
          .hasMessageContaining("admin");
      TestCore.await(() -> bobs.get(org.id()).teams().size() == 1, "Bob's computer hears of the team");
      assertThat(bobs.get(org.id()).teams().getFirst().role()).isEqualTo("member");
      // Bob leaves the team from his own computer, which the history names as his.
      bobs.removeTeamMember(org.id(), team.id(), member(bobs.get(org.id()), "bob@acme.test").person().id());
      assertThat(world.logs.state(org.id()).teamRole(team.id(), "test:bob")).isNull();

      // The history says in order what happened and who signed it.
      TestCore.await(() -> "team.remove".equals(alices.history(org.id()).getFirst().op()),
          "Alice's computer to read what Bob's signed");
      List<Organizations.HistoryEntry> history = alices.history(org.id());
      assertThat(history.getLast().op()).isEqualTo("org.create");
      assertThat(history.getFirst().op()).isEqualTo("team.remove");
      assertThat(history.getFirst().signedBy()).containsExactly("bob@acme.test");
      assertThat(history).extracting(Organizations.HistoryEntry::op).contains("member.invite", "member.add",
          "team.create", "team.add");

      // An invitation that waits is withdrawn; Bob leaves the company by himself; and nobody is left but Alice.
      alices.invite(org.id(), List.of("carol@acme.test"), null);
      String waiting = alices.get(org.id()).invitations().getFirst().id();
      alices.uninvite(org.id(), waiting);
      assertThat(alices.get(org.id()).invitations()).isEmpty();
      bobs.leave(org.id());
      assertThat(world.logs.state(org.id()).members()).containsOnlyKeys("test:alice");
    }
  }

  /**
   * First contact marks an admin as vouched for by their identity provider only when the certificate of every computer
   * of theirs in the root set says the address and the Workspace domain or tenant its entry states. Whoever makes an
   * organization writes its first root entries: a first one with a colleague's address and Bob's own domain beside a
   * real computer of theirs, or a real computer's entry with Bob's domain in place of its own.
   */
  @Test
  void firstContactVouchesForAnAdminOnlyWhenEveryEntryOfTheirsVerifies() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore core = world.start("orgs-first-contact")) {
      world.joinOnSignIn = false;
      world.signIn(core, "bob");
      DeviceKey mallorys = DeviceKey.generate(world.random);
      world.enroll(mallorys, "mallory", "elsewhere.test");
      ObjectNode real = world.logs.rootEntry("mallory", mallorys.id());
      ObjectNode forged = OrgOperation.deviceSigner(DeviceKey.generate(world.random).publicKey(),
          new OrgOperation.Account("test", "test:mallory"), "carol@acme.test", "acme.test",
          real.get("certificate").stringValue());
      Organizations bobs = core.bean(Organizations.class);
      List<Organizations.FirstContact.Admin> shown = new ArrayList<>();
      for (List<ObjectNode> roots : List.of(List.of(forged, real), List.of(real.deepCopy().put("organization",
          "acme.test")))) {
        shown.add(bobs.firstContact(group(world, mallorys, roots)).admins().getFirst());
      }
      assertThat(shown.getFirst()).as("a forged entry beside a real one: the real one's words, vouched for")
          .extracting(Organizations.FirstContact.Admin::address, Organizations.FirstContact.Admin::organization,
              Organizations.FirstContact.Admin::verified)
          .containsExactly(real.get("address").stringValue(), real.get("organization").stringValue(), true);
      assertThat(shown.get(1).verified()).as("a real entry naming Bob's domain").isFalse();
    }
  }

  /** A group whose genesis {@code creator}'s computer signs with {@code roots}, and that invites Bob. */
  private static String group(TeamWorld world, DeviceKey creator, List<ObjectNode> roots) {
    ObjectNode f = TeamsJson.object().put("kind", "group").put("name", "Acme").put("k", 1);
    ArrayNode entries = f.putArray("roots");
    roots.forEach(entries::add);
    f.putArray("sources");
    f.putObject("policy");
    String org = world.logs.found(creator, f);
    world.logs.append(org, world.logs.sign(org, OrgOperation.Op.MEMBER_INVITE, TeamsJson.object()
        .put("address", "bob@acme.test").put("external", false)
        .put("until", Instant.now().plus(Duration.ofDays(7)).getEpochSecond()), OrgSigner.of(creator)));
    return org;
  }

  @Test
  void aConfirmedChangePreservesTheInvitationAndAdmitsToItsCurrentTeams() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore admin = world.start("invite-teams-admin");
        TestCore joiner = world.start("invite-teams-person")) {
      world.joinOnSignIn = false;
      world.signIn(admin, "alice");
      var orgs = admin.bean(Organizations.class);
      var actions = admin.bean(TeamActions.class);
      String org = orgs.create("Acme", "company", false).org().id();
      String platform = orgs.createTeam(org, "Platform").id();
      String data = orgs.createTeam(org, "Data").id();
      String labs = orgs.createTeam(org, "Labs").id();
      var initial = inviteTeamAction("org-admit", org, "invite", List.of("bob@acme.test"), null, List.of(platform, data), null);
      var initialPrompt = actions.describe(initial);
      assertThat(initialPrompt.text()).contains("Platform", "Data", "bob@acme.test");
      actions.run(initial, initialPrompt.confirmed());
      var listing = orgs.get(org);
      assertThat(listing.multiTeamInvitations()).isTrue();
      var invite = listing.invitations().getFirst();
      assertThat(invite.teams()).containsExactlyInAnyOrder(platform, data);
      var edit = inviteTeamAction("org-widen", org, "invite-teams", null, invite.id(), List.of(labs, data), listing.version());
      var prompt = actions.describe(edit);
      assertThat(prompt.text()).contains("Labs", "Data", "bob@acme.test");
      var different = inviteTeamAction("org-widen", org, "invite-teams", null, invite.id(), List.of(labs), listing.version());
      assertThatThrownBy(() -> actions.run(different, prompt.confirmed())).isInstanceOf(ProblemException.class);
      actions.run(edit, prompt.confirmed());
      assertThatThrownBy(() -> actions.run(edit, prompt.confirmed())).isInstanceOf(ProblemException.class);
      var amended = orgs.get(org).invitations().getFirst();
      assertThat(amended.id()).isEqualTo(invite.id());
      assertThat(amended.until()).isEqualTo(invite.until());
      assertThat(amended.teams()).containsExactlyInAnyOrder(labs, data);
      world.signIn(joiner, "bob");
      var bobs = joiner.bean(Organizations.class);
      bobs.accept(bobs.invitations().getFirst().id(), org, bobs.firstContact(org).genesis());
      TestCore.await(() -> world.logs.state(org).member("test:bob"), "Bob's admission");
      var state = world.logs.state(org);
      assertThat(state.teamRole(data, "test:bob")).isEqualTo("member");
      assertThat(state.teamRole(labs, "test:bob")).isEqualTo("member");
      assertThat(state.teamRole(platform, "test:bob")).isNull();
    }
  }

  private static TeamActions.Action inviteTeamAction(String kind, String org, String what, List<String> addresses,
      String invitation, List<String> teams, String version) {
    var change = new TeamActions.OrgChange(what, null, null, null, addresses, null, null, null, null,
        null, null, null, null, null, null, invitation, teams, version);
    return new TeamActions.Action(kind, null, null, org, null, null, null, null, null, change);
  }

  @Test
  void adminsAreTheRootSetAndChangesOfItWaitForEnoughOfThem() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore first = world.start("orgs-root-a");
        TestCore second = world.start("orgs-root-b")) {
      world.joinOnSignIn = false;
      world.signIn(first, "alice");
      Organizations alices = first.bean(Organizations.class);
      Organizations.Created made = alices.create("Acme", "company", true);
      String org = made.org().id();
      alices.invite(org, List.of("bob@acme.test"), null);
      world.signIn(second, "bob");
      Organizations bobs = second.bean(Organizations.class);
      String bobsDevice = second.bean(Teams.class).status().device().id();
      bobs.accept(bobs.invitations().getFirst().id(), org, bobs.firstContact(org).genesis());
      TestCore.await(() -> world.logs.state(org).member("test:bob"), "Bob is admitted");

      // Alice makes Bob an admin: her computer verifies the certificate of the computer the history names as his,
      // and that computer joins the root set.
      String bob = member(alices.get(org), "bob@acme.test").person().id();
      assertThat(alices.setRole(org, bob, "admin")).as("with a threshold of one the change is made").isNull();
      OrgState state = world.logs.state(org);
      assertThat(state.admins()).containsExactly("test:alice", "test:bob");
      assertThat(state.roots().get(bobsDevice).certificate()).isEqualTo(world.enrollHash(bobsDevice));
      TestCore.await(() -> "admin".equals(bobs.get(org).role()), "Bob's computer sees that he administers");
      assertThat(bobs.get(org).key().signsHere()).isTrue();

      // Two admins now sign a change of the admins: one signature waits as a proposal for the other.
      assertThat(alices.setThreshold(org, 2)).isNull();
      String carolInvite = "carol@acme.test";
      alices.invite(org, List.of(carolInvite), null);
      Organizations.Proposal proposed = alices.setThreshold(org, 1);
      assertThat(proposed.state()).isEqualTo("open");
      assertThat(proposed.needed()).isEqualTo(2);
      assertThat(proposed.signedHere()).isTrue();
      assertThat(world.logs.state(org).k()).isEqualTo(2);
      TestCore.await(() -> !bobs.proposals(org).isEmpty(), "Bob's computer sees the proposal");
      Organizations.Proposal waiting = bobs.proposals(org).getFirst();
      assertThat(waiting.signedHere()).isFalse();
      assertThat(waiting.op()).isEqualTo("root.change");
      // It waits for Bob among what waits for him, in words; for Alice, who signed it, nothing waits.
      TeamInbox.Inbox bobsInbox = second.bean(TeamInbox.class).inbox(true);
      assertThat(bobsInbox.proposals()).singleElement().satisfies(p -> {
        assertThat(p.id()).isEqualTo(waiting.id());
        assertThat(p.orgName()).isEqualTo("Acme");
        assertThat(p.by()).isEqualTo("alice@acme.test");
        assertThat(p.words()).isEqualTo("make changes to the admins need 1");
      });
      assertThat(bobsInbox.count()).isEqualTo(1);
      assertThat(first.bean(TeamInbox.class).inbox(true).proposals()).isEmpty();
      Organizations.Proposal signed = bobs.signProposal(org, waiting.id());
      assertThat(signed.state()).isEqualTo("appended");
      assertThat(world.logs.state(org).k()).isEqualTo(1);
      assertThat(second.bean(TeamInbox.class).inbox(true).proposals()).isEmpty();

      // Bob's computer is removed from his account: the history still names it, and the Company key says so until
      // an admin takes it out.
      assertThat(alices.get(org).key().admins()).noneMatch(Organizations.Signer::removed);
      world.logs.removedDevices.add(bobsDevice);
      assertThat(alices.get(org).key().admins()).filteredOn(Organizations.Signer::removed)
          .extracting(Organizations.Signer::device).containsExactly(bobsDevice);
      world.logs.removedDevices.clear();

      // Bob stops being an admin: his computer leaves the root set and he is a client again.
      alices.setRole(org, bob, "member");
      assertThat(world.logs.state(org).admins()).containsExactly("test:alice");

      // The recovery code restores an admin: typed on Bob's computer, it signs that computer into the root set.
      assertThatThrownBy(() -> bobs.recover(org, OrgRecovery.newCode(world.random)))
          .isInstanceOf(ProblemException.class).hasMessageContaining("isn't the recovery code");
      assertThat(bobs.recover(org, made.recoveryCode().toLowerCase())).isNull();
      assertThat(world.logs.state(org).admins()).containsExactly("test:alice", "test:bob");
      // Replacing the code: the old key leaves the root set with the change that adds the new one.
      Organizations.Created replaced = alices.replaceRecovery(org);
      assertThat(replaced.recoveryCode()).isNotEqualTo(made.recoveryCode());
      assertThat(world.logs.state(org).recovery().orElseThrow().id())
          .isEqualTo(OrgRecovery.signer(replaced.recoveryCode()).id());
      assertThatThrownBy(() -> bobs.recover(org, made.recoveryCode())).isInstanceOf(ProblemException.class);

      // Who administers is read from the root entries, which the service hands out in pages: the genesis and six
      // changes of the admins here, two a page.
      world.logs.rootPage = 2;
      Organizations.FirstContact seen = bobs.firstContact(org);
      assertThat(seen.admins()).extracting(Organizations.FirstContact.Admin::address)
          .containsExactlyInAnyOrder("alice@acme.test", "bob@acme.test");
      assertThat(seen.threshold()).isEqualTo(1);
      assertThat(seen.recovery()).isTrue();
      assertThat(seen.companyCode()).isEqualTo(alices.get(org).key().companyCode());

      // A service that stops serving Bob as a member without any entry saying so changes nothing on his computer:
      // the history it verified still names him, and the organization is marked unconfirmed.
      world.logs.hiddenFrom.add("test:bob");
      Organizations.Org hidden = bobs.get(org);
      assertThat(hidden.role()).isEqualTo("admin");
      assertThat(hidden.unconfirmed()).isTrue();
      world.logs.hiddenFrom.clear();
      assertThat(bobs.get(org).unconfirmed()).isFalse();

      // Alice removes Bob. His computer reads the history through the entry that removed him, and nothing after it,
      // so it is the verified entry that says he no longer is a member.
      alices.setRole(org, bob, "member");
      alices.removeMember(org, bob);
      assertThat(world.logs.state(org).member("test:bob")).isFalse();
      alices.invite(org, List.of("dave@acme.test"), null);
      TestCore.await(() -> second.bean(com.gaterook.core.teams.internal.OrgLogs.class).followed(org)
          .map(f -> !f.state().member("test:bob")).orElse(false), "Bob's computer verifies his removal");
      OrgState bobsView = second.bean(com.gaterook.core.teams.internal.OrgLogs.class).followed(org).orElseThrow()
          .state();
      assertThat(bobsView.seq()).as("nothing after the removal").isLessThan(world.logs.state(org).seq());
      assertThat(bobs.get(org).role()).isNull();
      assertThat(bobs.get(org).access()).isNull();
      assertThat(bobs.get(org).unconfirmed()).isFalse();

      // Deleting the organization is a root operation too.
      assertThat(alices.delete(org)).isNull();
      assertThat(world.logs.state(org).deleted()).isTrue();
    }
  }
}
