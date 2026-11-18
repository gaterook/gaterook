package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.teams.protocol.OrgOperation.Op;
import com.gaterook.teams.protocol.OrgSigner;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/**
 * One computer, two accounts in turn: a share offered under the first ends when the second signs in, even where the
 * Team Service still lists its invitation, and what waits for an organization that was deleted ends with it.
 */
class AccountSwitchIT {

  @Test
  void aShareOfferedUnderAnotherAccountOfThisComputerIsNoLongerOfferedAndADeletionEndsWhatWaits() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore home = world.start("switch-home");
        TestCore carols = world.start("switch-carol")) {
      // Alice, an admin, shares "Stage" from this computer with Bob and Carol.
      world.signIn(home, "alice");
      TeamFixtures.endpoint(home, "stage-share", "stage-db");
      Shares.Share share = home.bean(Shares.class).create("stage-share", world.org, null, "Stage", "remote",
          List.of(new Shares.Invitee("bob@acme.test", false), new Shares.Invitee("carol@acme.test", false)),
          List.of(new Shares.Offered("stage-db", "sql_query", "READ_ONLY")), "anytime", "confirm", "host", null);
      // Carol accepts on her own computer; her request waits for Alice's approval.
      world.signIn(carols, "carol");
      String carolsRequest = TeamFixtures.accept(world, carols, "carol");

      // Bob signs in on Alice's computer: what Alice offered from it ends here, since it can't sign as her any more.
      world.signIn(home, "bob");
      TestCore.await(() -> home.bean(Shares.class).list().stream().anyMatch(s -> s.id().equals(share.id())
          && !"active".equals(s.state())), "Alice's share to end on this computer");

      // The Team Service still lists Bob's invitation to it, as the one the owner used did. This computer offers it
      // no more, and refuses to accept it in words of its own.
      ReceivedShares received = home.bean(ReceivedShares.class);
      assertThat(received.offers()).noneMatch(o -> o.share().equals(share.id()));
      JsonNode listed = home.bean(TeamAccounts.class).call("GET", "/v1/shares?role=recipient", null);
      String invitation = null;
      for (JsonNode s : listed) {
        if (s.path("id").asString("").equals(share.id())) {
          invitation = s.path("invitations").get(0).path("id").asString();
        }
      }
      assertThat(invitation).as("the service still lists it").isNotNull();
      String listedInvitation = invitation;
      assertThatThrownBy(() -> received.accept(listedInvitation, "device", "offer", "certificate"))
          .isInstanceOf(ProblemException.class).hasMessageContaining("“Stage” was stopped by its host.");

      // An admin deletes the organization. Carol's request, which nobody will answer now, ends with why.
      world.logs.append(world.org, world.logs.sign(world.org, Op.ORG_DELETE, TeamsJson.object(),
          OrgSigner.of(world.rootKey)));
      carols.bean(OrgLogs.class).sync(world.org);
      ReceivedShares.Received ended = carols.bean(ReceivedShares.class).list().stream()
          .filter(r -> carolsRequest.equals(r.request())).findFirst().orElseThrow();
      assertThat(ended.state()).isEqualTo("revoked");
      assertThat(ended.reason()).isEqualTo("org-deleted");
      // Nor is anything of the deleted organization offered or accepted.
      assertThat(carols.bean(ReceivedShares.class).offers()).isEmpty();

      // The share this computer offered names its organization by the name its history had, as deleted.
      home.bean(OrgLogs.class).sync(world.org);
      Shares.Share gone = home.bean(Shares.class).list().stream().filter(s -> s.id().equals(share.id()))
          .findFirst().orElseThrow();
      assertThat(gone.orgName()).isEqualTo("Acme");
      assertThat(gone.orgDeleted()).isTrue();
      assertThat(world.problems).isEmpty();
    }
  }
}
