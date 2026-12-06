package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.internal.broker.PermissionBroker;
import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.run.ActiveRun;
import com.gaterook.core.development.internal.run.ItemWriter;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.ProblemException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;

class RunTicketsTest {
  private final Clock clock = mock(Clock.class);
  private final RunRows rows = mock(RunRows.class);
  private final Trackers trackers = mock(Trackers.class);
  private final TaskSkills skills = mock(TaskSkills.class);
  private final RunTickets tickets = new RunTickets(rows, trackers, new LocalListener(() -> 7465), clock, skills);
  private final ActiveRun run = new ActiveRun("run", null, new PermissionBroker(Mode.EDIT, null), null);
  private final Instant start = Instant.parse("2026-01-15T00:00:00Z");

  @Test
  void replacementExpiryAndStopInvalidateEvenAPreviouslyAuthenticatedRequest() {
    when(clock.instant()).thenReturn(start);
    var first = tickets.endpoints(run, List.of()).getFirst();
    var oldAccess = tickets.authenticate(first.token()).orElseThrow();
    var replacement = tickets.endpoints(run, List.of()).getFirst();
    assertThat(tickets.authenticate(first.token())).isEmpty();
    assertThatThrownBy(() -> oldAccess.get("PAY-1")).isInstanceOf(ProblemException.class);
    var current = tickets.authenticate(replacement.token()).orElseThrow();
    when(clock.instant()).thenReturn(start.plus(Duration.ofDays(7)));
    assertThat(tickets.authenticate(replacement.token())).isEmpty();
    assertThatThrownBy(() -> current.comment("PAY-1", "Done", "1")).isInstanceOf(ProblemException.class);
    when(clock.instant()).thenReturn(start);
    tickets.close(run);
    assertThatThrownBy(() -> current.list(null, null)).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> current.listSkills("")).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> current.skillInstructions("/ecc:orch-add-feature", null)).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> current.skillInstructions("/ecc:orch-add-feature", "notes.md")).isInstanceOf(ProblemException.class);
    verifyNoInteractions(rows, trackers, skills);
  }

  @Test
  void eachStageSessionGetsAnAccessOfItsOwnThatEndsWithoutTouchingTheRunsOrTheOtherStagesOwn() {
    when(clock.instant()).thenReturn(start);
    var main = tickets.endpoints(run, List.of()).getFirst();
    var review = tickets.stage(run, RunTickets.Role.PLAN_REVIEW);
    var tests = tickets.stage(run, RunTickets.Role.TEST_PLAN);
    var mainAccess = tickets.authenticate(main.token()).orElseThrow();
    var reviewAccess = tickets.authenticate(review.token()).orElseThrow();
    assertThat(mainAccess.role()).isEqualTo(RunTickets.Role.MAIN);
    assertThat(reviewAccess.role()).isEqualTo(RunTickets.Role.PLAN_REVIEW);
    assertThat(tickets.authenticate(tests.token()).orElseThrow().role()).isEqualTo(RunTickets.Role.TEST_PLAN);
    assertThat(reviewAccess.runId()).isEqualTo(mainAccess.runId()).isEqualTo("run");

    var next = tickets.stage(run, RunTickets.Role.PLAN_REVIEW);
    assertThat(tickets.authenticate(review.token())).as("a new review replaces the earlier one's access").isEmpty();
    assertThat(tickets.authenticate(next.token())).isPresent();
    tickets.closeStage(run, RunTickets.Role.PLAN_REVIEW);
    assertThat(tickets.authenticate(next.token())).isEmpty();
    assertThat(tickets.authenticate(main.token())).as("the run's own access stays").isPresent();
    assertThat(tickets.authenticate(tests.token())).as("and so does the test plan's").isPresent();

    // The three checks of a round work at the same time, each with an access of its own.
    var checks = RunTickets.Role.CHECKS.stream().map(role -> tickets.stage(run, role)).toList();
    assertThat(checks).extracting(c -> tickets.authenticate(c.token()).orElseThrow().role())
        .containsExactly(RunTickets.Role.TESTS, RunTickets.Role.CODE_REVIEW, RunTickets.Role.SECURITY);
    tickets.closeStage(run, RunTickets.Role.SECURITY);
    assertThat(tickets.authenticate(checks.get(2).token())).isEmpty();
    assertThat(tickets.authenticate(checks.get(0).token())).as("the other checks go on").isPresent();

    var again = tickets.stage(run, RunTickets.Role.PLAN_REVIEW);
    tickets.close(run);
    assertThat(tickets.authenticate(again.token())).isEmpty();
    assertThat(tickets.authenticate(tests.token())).isEmpty();
    assertThat(tickets.authenticate(checks.get(1).token())).isEmpty();
    assertThat(tickets.authenticate(main.token())).isEmpty();
    verifyNoInteractions(rows, trackers, skills);
  }

  @Test
  void eachSessionReportsOnlyItsOwnStagesAndOnlyTheChecksReadTheChangesThroughTools() {
    assertThat(RunTickets.reportTools(RunTickets.Role.MAIN)).extracting(RunTickets.ReportTool::name)
        .containsExactly("report_brief", "report_plan", "report_work", "report_environment", "report_retro");
    assertThat(RunTickets.reportTools(RunTickets.Role.PLAN_REVIEW)).extracting(RunTickets.ReportTool::name)
        .containsExactly("report_plan_review");
    assertThat(RunTickets.reportTools(RunTickets.Role.TEST_PLAN)).extracting(RunTickets.ReportTool::name)
        .containsExactly("report_test_plan");
    for (RunTickets.Role check : RunTickets.Role.CHECKS) {
      assertThat(RunTickets.reportTools(check)).extracting(RunTickets.ReportTool::name).containsExactly("report_check");
      assertThat(check.checks()).isTrue();
      assertThat(check.stage()).isEqualTo(com.gaterook.core.development.internal.run.Stage.CHECKS);
    }
    assertThat(RunTickets.Role.CHECKS).extracting(RunTickets.Role::part, RunTickets.Role::folder).containsExactly(
        org.assertj.core.groups.Tuple.tuple("tests", "tests"),
        org.assertj.core.groups.Tuple.tuple("code-review", "code-review"),
        org.assertj.core.groups.Tuple.tuple("security", "security"));
    assertThat(List.of(RunTickets.Role.MAIN, RunTickets.Role.PLAN_REVIEW, RunTickets.Role.TEST_PLAN))
        .noneMatch(RunTickets.Role::checks);
  }

  @Test
  void cancellationWithdrawsOnlyThisGrantsWaitingCommentAndPreventsLaterApproval() throws Exception {
    when(clock.instant()).thenReturn(start);
    PermissionBroker broker = new PermissionBroker(Mode.ASK, null);
    ItemWriter items = mock(ItemWriter.class);
    when(items.agentId(anyString())).thenCallRealMethod();
    ActiveRun asking = spy(new ActiveRun("asking", items, broker, mock(ActiveRun.Host.class)));
    when(asking.nextId("ticket-comment")).thenReturn("first", "second");
    var row = mock(DevelopmentRunEntity.class);
    when(rows.get("asking")).thenReturn(row);
    when(rows.verified(row)).thenReturn(true);
    when(row.getState()).thenReturn("working");
    when(row.getScopeKey()).thenReturn("PAY");
    when(row.getConnectionId()).thenReturn("jira");
    when(row.getMode()).thenReturn("ask");
    var previous = tickets.authenticate(tickets.endpoints(asking, List.of()).getFirst().token()).orElseThrow();
    var current = tickets.authenticate(tickets.endpoints(asking, List.of()).getFirst().token()).orElseThrow();
    try {
      var first = CompletableFuture.supplyAsync(() -> current.comment("PAY-1", "Reviewed", "1"));
      awaitPermission(broker, "perm:first");
      previous.cancelComment("1");
      broker.answer("perm:first", "allow");
      first.get(5, TimeUnit.SECONDS);
      verify(trackers).runComment("jira", "PAY", "PAY-1", "Reviewed");

      var second = CompletableFuture.supplyAsync(() -> current.comment("PAY-1", "Withdrawn", "1"));
      awaitPermission(broker, "perm:second");
      current.cancelComment("1");
      assertThatThrownBy(() -> second.get(5, TimeUnit.SECONDS)).hasCauseInstanceOf(ProblemException.class)
          .hasRootCauseMessage("The client cancelled this comment.");
      assertThat(broker.anyWaiting()).isFalse();
      assertThatThrownBy(() -> broker.answer("perm:second", "allow")).isInstanceOf(ProblemException.class);
      org.mockito.Mockito.verifyNoMoreInteractions(trackers);
    } finally {
      broker.endAll("Test ended.");
    }
  }

  private static void awaitPermission(PermissionBroker broker, String id) throws InterruptedException {
    for (int i = 0; i < 500 && !broker.waiting(id); i++) {
      Thread.sleep(10);
    }
    assertThat(broker.waiting(id)).isTrue();
  }

  @Test
  void changedRunRowsOrAnUnverifiedModeCannotAuthorizeReadsOrWrites() {
    when(clock.instant()).thenReturn(start);
    var access = tickets.authenticate(tickets.endpoints(run, List.of()).getFirst().token()).orElseThrow();
    var row = mock(DevelopmentRunEntity.class);
    when(rows.get("run")).thenReturn(row);
    when(rows.verified(row)).thenReturn(false);
    assertThatThrownBy(() -> access.listSkills("")).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> access.get("PAY-1")).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> access.comment("PAY-1", "Done", "1")).isInstanceOf(ProblemException.class);
    when(rows.verified(row)).thenReturn(true);
    when(row.getState()).thenReturn("working");
    when(row.getScopeKey()).thenReturn("PAY");
    when(row.getMode()).thenReturn("plan");
    assertThatThrownBy(() -> access.comment("PAY-1", "Done", "1")).isInstanceOf(ProblemException.class);
    when(row.getMode()).thenReturn("edit");
    when(row.getState()).thenReturn("handed-off");
    assertThatThrownBy(() -> access.get("PAY-1")).isInstanceOf(ProblemException.class);
    verifyNoInteractions(trackers, skills);
  }
}
