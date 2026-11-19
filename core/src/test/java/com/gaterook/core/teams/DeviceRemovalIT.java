package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.teams.protocol.OrgSigner;
import com.gaterook.testfixtures.TestCore;
import org.junit.jupiter.api.Test;

/**
 * Removing another computer of one's own (docs/teams.md §3, §11): the Team Service is told, a host ends what it gave
 * that computer on a revocation it verified itself, an admin's computer takes it out of the organization's history,
 * and a computer that signs as an admin is refused with what to do first.
 */
class DeviceRemovalIT {

  private static String id(TestCore core) {
    return core.bean(Teams.class).status().device().id();
  }

  private static Teams.Device device(TestCore core, String id) {
    return core.bean(Teams.class).devices().stream().filter(d -> d.id().equals(id)).findFirst().orElseThrow();
  }

  @Test
  void aRemovedComputerLosesWhatItWasGivenAndLeavesTheHistory() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore host = world.start("rm-host");
        TestCore bobOld = world.start("rm-bob-old"); TestCore bobNew = world.start("rm-bob-new")) {
      // Alice, an admin, shares "Stage" with Bob, a client, who accepts on his old laptop.
      world.signIn(host, "alice");
      TeamFixtures.endpoint(host, "stage-share", "stage-db");
      Shares.Share share = TeamFixtures.share(host, "stage-share", "stage-db", "Stage", "bob@acme.test", "host");
      world.signIn(bobOld, "bob");
      world.makeClient("bob");
      bobOld.bean(OrgLogs.class).sync(world.org);
      String request = TeamFixtures.accept(world, bobOld, "bob");
      Shares.Grant grant = TeamFixtures.approve(host, share.id(), request);
      String old = id(bobOld);
      world.deviceNames.put(old, "Old laptop");

      // Bob signs in on a new computer, which the history doesn't name for him.
      world.signIn(bobNew, "bob");
      bobNew.bean(OrgLogs.class).follow(world.org, world.genesis());
      Teams.Device listed = device(bobNew, old);
      assertThat(listed.current()).isFalse();
      assertThat(listed.signsIn()).as("where it signs for him").containsExactly("Acme");
      assertThat(listed.admin()).isEmpty();
      assertThat(device(bobNew, id(bobNew)).current()).isTrue();

      Teams.Removed removed = bobNew.bean(Teams.class).removeDevice(old);
      assertThat(removed.name()).isEqualTo("“Old laptop”");
      assertThat(removed.takenOut()).as("the new computer signs nothing for him in Acme").isEmpty();
      assertThat(removed.waiting()).containsExactly("Acme");
      assertThat(world.removedDevices).containsExactly(old);
      assertThat(device(bobNew, old).state()).isEqualTo("revoked");

      // Alice's computer never met the new one: it verifies the new computer's certificate, which came with the
      // notice, ends the grant, and as an admin's computer takes the old laptop out of Acme's history.
      TestCore.await(() -> host.bean(Shares.class).list().stream().filter(s -> s.id().equals(share.id()))
          .flatMap(s -> s.grants().stream()).filter(g -> g.id().equals(grant.id()))
          .noneMatch(g -> "live".equals(g.state())), "the host to end the removed computer's grant");
      TestCore.await(() -> world.logs.state(world.org).removed(old), "an admin's computer to take it out");
      assertThat(world.logs.state(world.org).devices("test:bob", java.time.Instant.now())).isEmpty();
      assertThat(world.revocations).as("the host tells the service the grant ended").isNotEmpty();
      assertThatThrownBy(() -> bobNew.bean(Teams.class).removeDevice(old)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("removed already");
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void anAdminComputerIsTakenOutOfTheAdminsBeforeItIsRemoved() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore desk = world.start("rm-desk");
        TestCore laptop = world.start("rm-laptop")) {
      world.signIn(desk, "alice");
      world.signIn(laptop, "alice");
      String deskId = id(desk);
      String laptopId = id(laptop);
      world.deviceNames.put(deskId, "Desk");

      // The laptop doesn't follow Acme yet: the Team Service refuses, and names the organization.
      assertThatThrownBy(() -> laptop.bean(Teams.class).removeDevice(deskId)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("signs as an admin of Acme").hasMessageContaining("People › Company key");

      // Following it, the laptop says why and what to do first: another admin takes the desk out.
      laptop.bean(OrgLogs.class).follow(world.org, world.genesis());
      Teams.AdminOf why = device(laptop, deskId).admin().getFirst();
      assertThat(why.name()).isEqualTo("Acme");
      assertThat(why.fromHere()).isFalse();
      assertThat(why.words()).contains("“Desk” is one of the computers that sign for you as an admin of Acme")
          .contains("Ask another admin of Acme to take it out of the admins");
      assertThatThrownBy(() -> laptop.bean(Teams.class).removeDevice(deskId)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("Ask another admin of Acme");
      assertThat(world.removedDevices).isEmpty();

      // Once the laptop signs as an admin too, it can make that change itself; the removal still waits for it.
      world.logs.makeAdmin(world.org, OrgSigner.of(world.rootKey), "alice", laptopId);
      laptop.bean(OrgLogs.class).sync(world.org);
      why = device(laptop, deskId).admin().getFirst();
      assertThat(why.fromHere()).isTrue();
      assertThat(why.words()).contains("Take it out of Acme's admins, then remove it here.");
      assertThat(why.need()).isEqualTo("Acme needs one admin's signature for that change: this computer's.");
      assertThatThrownBy(() -> laptop.bean(Teams.class).removeDevice(deskId)).isInstanceOf(ProblemException.class);

      laptop.bean(Organizations.class).removeRootComputer(world.org, deskId);
      Teams.Removed removed = laptop.bean(Teams.class).removeDevice(deskId);
      // The laptop is Alice's in Acme's history: it takes the desk, the computer she joined from, out itself.
      assertThat(removed.takenOut()).containsExactly("Acme");
      assertThat(removed.waiting()).isEmpty();
      assertThat(world.logs.state(world.org).removed(deskId)).isTrue();
      assertThat(world.logs.state(world.org).admin("test:alice")).isTrue();
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void aComputerOfAnAccountInNoOrganizationIsRemovedToo() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore home = world.start("rm-alone")) {
      world.joinOnSignIn = false;
      world.signIn(home, "zoe");
      String device = id(home);
      home.bean(Teams.class).signOut(true);
      // The revocation names no organization of the account, as the service takes it from an account in none.
      assertThat(world.removedDevices).containsExactly(device);
      assertThat(world.problems).isEmpty();
    }
  }
}
