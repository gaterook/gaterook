package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.playground.PlaygroundService;
import com.gaterook.core.teams.internal.TeamEvents;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.FakeConnectors;
import com.gaterook.testfixtures.TestCore;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * A share's tools change after sharing (the owner's request of 2026-11-21): its owner turns a tool off, or lets it
 * run less freely, from the page at once; sharing a tool, or letting one run more freely, only as the desktop's
 * confirmed action, whose prompt says what widens. The gate takes each change before the next call.
 */
class ShareToolsIT {

  private static TeamActions.Action tools(String share, Shares.Offered... changes) {
    return new TeamActions.Action("share-tools", share, null, null, null, null, null, null, null, null, null, null,
        null, null, null, List.of(changes));
  }

  private static TeamActions.Action invite(String share, Shares.Invitee... people) {
    return new TeamActions.Action("share-invite", share, null, null, null, null, null, null, null, null, null, null,
        null, null, null, null, List.of(people));
  }

  @Test
  void theOwnerAddsPeopleToAShareWithoutRolesAsConfirmed() throws Exception {
    try (TeamWorld world = new TeamWorld(); TestCore alice = world.start("invite-alice")) {
      world.signIn(alice, "alice");
      alice.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(world.org);
      TeamFixtures.endpoint(alice, "dev-share", "dev-db");
      Shares.Share share = TeamFixtures.share(alice, "dev-share", "dev-db", "Dev data", "carol@acme.test", "host");
      TeamActions actions = alice.bean(TeamActions.class);

      // Adding people is the desktop's: the prompt names them, and each still asks and is approved before any access.
      TeamActions.Action add = invite(share.id(), new Shares.Invitee("dave@acme.test", false));
      TeamActions.Described asked = actions.describe(add);
      assertThat(asked.text()).startsWith("invite dave@acme.test to “Dev data”: each asks from their own GateRook");
      actions.run(add, asked.confirmed());
      assertThat(world.invitation(share.id(), "dave@acme.test")).isNotBlank();
      assertThat(world.invitation(share.id(), "carol@acme.test")).isNotBlank();
      // Nobody chosen who isn't invited already: nothing to confirm.
      assertThatThrownBy(() -> actions.describe(add)).isInstanceOf(ProblemException.class)
          .hasMessageContaining("invited to “Dev data” already");
      assertThat(world.problems).isEmpty();
    }
  }

  @Test
  void theOwnerNarrowsToolsAtOnceAndWidensThemOnlyAsConfirmed() throws Exception {
    FakeDesktop.Air air = new FakeDesktop.Air();
    try (TeamWorld world = new TeamWorld(); TestCore alice = world.start("tools-alice");
        TestCore carol = world.start("tools-carol"); FakeDesktop aliceDesktop = new FakeDesktop(alice, air, 'A');
        FakeDesktop carolDesktop = new FakeDesktop(carol, air, 'C')) {
      aliceDesktop.attached(alice);
      carolDesktop.attached(carol);
      world.signIn(alice, "alice");
      world.signIn(carol, "carol");
      world.makeClient("carol");
      for (TestCore each : List.of(alice, carol)) {
        each.bean(com.gaterook.core.teams.internal.OrgLogs.class).sync(world.org);
      }
      TestCore.await(() -> alice.bean(TeamEvents.class).connected() && carol.bean(TeamEvents.class).connected(),
          "the realtime channels");

      // Alice, an admin, shares sql_query (Read only) and sql_execute (Approval) of her endpoint with Carol.
      TeamFixtures.endpoint(alice, "dev-share", "dev-db");
      Shares shares = alice.bean(Shares.class);
      Shares.Share share = TeamFixtures.share(alice, "dev-share", "dev-db", "Dev data", "carol@acme.test", "host");
      assertThat(share.toolChoices()).extracting(Shares.ToolChoice::tool, Shares.ToolChoice::ceiling)
          .contains(org.assertj.core.groups.Tuple.tuple("sql_query", Mode.READ_ONLY),
              org.assertj.core.groups.Tuple.tuple("sql_execute", Mode.APPROVAL));
      assertThat(share.toolChoices()).filteredOn(c -> c.tool().equals("sql_execute")).singleElement()
          .satisfies(c -> assertThat(c.readOnlyAllowed()).isFalse());
      Shares.Grant grant = TeamFixtures.approve(alice, share.id(), TeamFixtures.accept(world, carol, "carol"));
      ReceivedShares received = carol.bean(ReceivedShares.class);
      TestCore.await(() -> received.list().stream().anyMatch(r -> r.id().equals(grant.id())),
          "Alice's approval to reach Carol");
      TeamFixtures.emptyEndpoint(carol, "my-dev");
      received.use(grant.id(), "my-dev", null);
      PlaygroundService playground = carol.bean(PlaygroundService.class);
      ObjectNode args = TeamsJson.object().put("host_connection", "dev-db").put("sql", "select 1");
      assertThat(playground.call("my-dev", "dev_sql_query", args, PlaygroundService.LEGACY).isError()).isFalse();

      // What the page may do by itself is narrow: anything wider, a mode a tool can't run in, or no tool left, is
      // refused, and nothing changes.
      assertThatThrownBy(() -> shares.narrowTools(share.id(), List.of(new Shares.Offered("dev-db", "sql_execute",
          "BYPASS")))).isInstanceOf(ProblemException.class).hasMessageContaining("needs your confirmation in the "
          + "GateRook desktop app");
      assertThatThrownBy(() -> shares.narrowTools(share.id(), List.of(new Shares.Offered("dev-db", "sql_execute",
          "READ_ONLY")))).isInstanceOf(ProblemException.class).hasMessageContaining("changes data");
      assertThatThrownBy(() -> shares.narrowTools(share.id(), List.of(new Shares.Offered("dev-db", "sql_query", "OFF"),
          new Shares.Offered("dev-db", "sql_execute", "OFF")))).isInstanceOf(ProblemException.class)
          .hasMessageContaining("Keep at least one tool on");
      assertThatThrownBy(() -> shares.narrowTools(share.id(), List.of(new Shares.Offered("dev-db", "nope", "OFF"))))
          .isInstanceOf(ProblemException.class).hasMessageContaining("isn't on in dev-share");

      // Approval is stricter than Read only, as the gate ranks the modes: every call waits. The page makes sql_query
      // wait for approval by itself; Read only again, where reads run unasked, is the desktop's.
      Shares.Share stricter = shares.narrowTools(share.id(), List.of(new Shares.Offered("dev-db", "sql_query",
          "APPROVAL")));
      assertThat(stricter.toolChoices()).filteredOn(c -> c.tool().equals("sql_query")).singleElement()
          .satisfies(c -> assertThat(c.ceiling()).isEqualTo(Mode.APPROVAL));
      assertThatThrownBy(() -> shares.narrowTools(share.id(), List.of(new Shares.Offered("dev-db", "sql_query",
          "READ_ONLY")))).isInstanceOf(ProblemException.class).hasMessageContaining("needs your confirmation");

      // A change that only narrows is nothing to confirm in the desktop: the page saves it.
      assertThatThrownBy(() -> alice.bean(TeamActions.class).describe(tools(share.id(), new Shares.Offered("dev-db",
          "sql_execute", "OFF")))).isInstanceOf(ProblemException.class).hasMessageContaining("save it from the page");

      // Alice turns sql_query off from the page: Carol's next call is refused on Alice's computer, before it runs.
      Shares.Share narrowed = shares.narrowTools(share.id(), List.of(new Shares.Offered("dev-db", "sql_query", "OFF")));
      assertThat(narrowed.version()).isGreaterThan(share.version());
      assertThat(narrowed.toolChoices()).filteredOn(c -> c.tool().equals("sql_query")).singleElement()
          .satisfies(c -> assertThat(c.ceiling()).isEqualTo(Mode.OFF));
      int before = FakeConnectors.EXECUTIONS.size();
      assertThat(playground.call("my-dev", "dev_sql_query", args, PlaygroundService.LEGACY).isError()).isTrue();
      assertThat(FakeConnectors.EXECUTIONS).hasSize(before);

      // Sharing it again is the desktop's: the prompt says what widens, and the confirmation binds exactly that change.
      TeamActions actions = alice.bean(TeamActions.class);
      TeamActions.Action again = tools(share.id(), new Shares.Offered("dev-db", "sql_query", "READ_ONLY"));
      TeamActions.Described asked = actions.describe(again);
      assertThat(asked.text()).contains("call more: sql_query on dev-db: Read only");
      assertThatThrownBy(() -> actions.run(tools(share.id(), new Shares.Offered("dev-db", "sql_query", "APPROVAL")),
          asked.confirmed())).isInstanceOf(ProblemException.class);
      actions.run(again, asked.confirmed());
      TestCore.await(() -> !playground.call("my-dev", "dev_sql_query", args, PlaygroundService.LEGACY).isError(),
          "Carol's call to run again once the tool is shared again");
      assertThat(world.problems).isEmpty();
    }
  }
}
