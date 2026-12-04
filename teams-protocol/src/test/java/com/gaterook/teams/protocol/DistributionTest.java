package com.gaterook.teams.protocol;

import static com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_INVITE;
import static com.gaterook.teams.protocol.OrgOperation.Op.ORG_UPDATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_ADD;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_CREATE;
import static com.gaterook.teams.protocol.OrgOperation.Op.TEAM_REMOVE;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Duration;
import java.util.List;
import org.junit.jupiter.api.Test;

class DistributionTest {
  @Test
  void teamUnionIncludesPendingInvitesAndCreatorAndTracksLaterMembership() {
    var w = new OrgWorld();
    var admin = w.person("alex", "acme.com");
    var host = w.person("bob", "acme.com");
    var late = w.person("clem", "acme.com");
    var pending = w.person("dana", "acme.com");
    w.append(w.genesis(admin, "company", null));
    w.admit(admin, host);
    w.admit(admin, late);
    var teams = List.of("tm_alpha01", "tm_beta001");
    for (String id : teams) {
      w.append(w.op(TEAM_CREATE, w.team(id, "Team " + id), admin.signer()));
      w.append(w.op(TEAM_ADD, w.teamMember(id, host, "member"), admin.signer()));
    }
    var invitation = w.invite(pending.address(), false, null, Duration.ofDays(2));
    teams.forEach(invitation.putArray("teams")::add);
    var invited = w.op(MEMBER_INVITE, invitation, admin.signer());
    w.append(invited);
    var plan = new Distribution("sh_example01", new Distribution.Audience("teams", teams, List.of()),
        List.of(new Distribution.Participant(admin.address(), "client"), new Distribution.Participant(host.address(), "host"),
            new Distribution.Participant(pending.address(), "client")), "ask", "host", null, 1);
    assertThat(plan.resolve(w.state, admin.key(), w.now)).containsOnlyKeys(admin.address(), host.address(), pending.address());
    assertThat(Distribution.parse(plan.toJson())).isEqualTo(plan);
    var change = w.fields().put("invite", OrgWorld.opId(invited));
    change.putArray("teams");
    w.append(w.op(OrgOperation.Op.MEMBER_INVITE_TEAMS, change, admin.signer()));
    assertThat(plan.clients(w.state, admin.address(), w.now)).doesNotContainKey(pending.address());
    change.putArray("teams").add(teams.get(1));
    w.append(w.op(OrgOperation.Op.MEMBER_INVITE_TEAMS, change, admin.signer()));
    assertThat(plan.clients(w.state, admin.address(), w.now)).containsKey(pending.address());
    w.append(w.op(TEAM_ADD, w.teamMember(teams.get(1), late, "member"), admin.signer()));
    assertThat(plan.clients(w.state, admin.address(), w.now)).containsOnlyKeys(admin.address(), pending.address(), late.address());
    w.append(w.op(TEAM_REMOVE, w.teamMember(teams.get(1), late, null), admin.signer()));
    assertThat(plan.clients(w.state, admin.address(), w.now.plus(Duration.ofDays(3)))).containsOnlyKeys(admin.address());
  }

  @Test
  void neverMakesAnEmailCodesPersonAHostOfSomebodyElsesShare() {
    var w = new OrgWorld();
    var admin = w.person("alex", "acme.com");
    var other = w.person("bob", "acme.com");
    w.append(w.genesis(admin, "company", null));
    w.append(w.op(ORG_UPDATE, w.fields().put("allowExternal", true), admin.signer()));
    w.admit(admin, other);
    String address = "erin@outlook.com";
    var erin = new OrgWorld.Person("erin", new OrgOperation.Account(EmailIdentity.PROVIDER,
        EmailIdentity.accountKey(address)), address, null, List.of(DeviceKey.generate(new java.security.SecureRandom())),
        other.certificate());
    w.admit(admin, erin, true);
    var audience = new Distribution.Audience("people", List.of(), List.of(erin.address(), other.address()));
    var asHost = new Distribution("sh_example01", audience, List.of(new Distribution.Participant(admin.address(), "host"),
        new Distribution.Participant(erin.address(), "host"), new Distribution.Participant(other.address(), "client")),
        "ask", "host", null, 1);
    assertThatThrownBy(() -> asHost.resolve(w.state, admin.key(), w.now)).isInstanceOf(ProtocolException.class)
        .hasMessageContaining("signs in with a code GateRook emails");
    assertThat(Distribution.byEmailCode(w.state, erin.address())).isTrue();
    assertThat(Distribution.byEmailCode(w.state, other.address())).isFalse();
    // Somebody not yet a member, at an address only an emailed code may vouch for, is one too.
    assertThat(Distribution.byEmailCode(w.state, "newcomer@yahoo.com")).isTrue();
    assertThat(Distribution.byEmailCode(w.state, "newcomer@gmail.com")).isFalse();
    // As a client they take part like anybody.
    var asClient = new Distribution("sh_example01", audience, List.of(new Distribution.Participant(admin.address(), "host"),
        new Distribution.Participant(erin.address(), "client"), new Distribution.Participant(other.address(), "host")),
        "ask", "host", null, 1);
    assertThat(asClient.resolve(w.state, admin.key(), w.now)).containsEntry(erin.address(), true);
  }

  @Test
  void rejectsIncompleteDuplicateAndHostlessAssignments() {
    var w = new OrgWorld();
    var admin = w.person("alex", "acme.com");
    var person = w.person("bob", "acme.com");
    w.append(w.genesis(admin, "company", null));
    w.admit(admin, person);
    var audience = new Distribution.Audience("people", List.of(), List.of(person.address()));
    var host = new Distribution.Participant(admin.address(), "host");
    assertThatThrownBy(() -> new Distribution("sh_example01", audience, List.of(host, host), "ask", "host", null, 1))
        .isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> new Distribution("sh_example01", audience,
        List.of(new Distribution.Participant(admin.address(), "client")), "ask", "host", null, 1))
        .isInstanceOf(ProtocolException.class);
    var incomplete = new Distribution("sh_example01", audience, List.of(host), "ask", "host", null, 1);
    assertThatThrownBy(() -> incomplete.resolve(w.state, admin.key(), w.now)).isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> incomplete.resolve(w.state, person.key(), w.now)).isInstanceOf(ProtocolException.class);
  }
}
