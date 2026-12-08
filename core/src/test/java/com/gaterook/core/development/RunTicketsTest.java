package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.same;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.internal.broker.PermissionBroker;
import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.run.ActiveRun;
import com.gaterook.core.development.internal.run.AgentMemories;
import com.gaterook.core.development.internal.run.RunWorkspace;
import com.gaterook.core.development.internal.run.ItemWriter;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.development.internal.session.AgentSession.Mode;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

class RunTicketsTest {
  private final Clock clock = mock(Clock.class);
  private final RunRows rows = mock(RunRows.class);
  private final Trackers trackers = mock(Trackers.class);
  private final TaskSkills skills = mock(TaskSkills.class);
  private final AgentMemories memories = mock(AgentMemories.class);
  private final Masker masker = new Masker();
  private final RunTickets tickets = new RunTickets(rows, trackers, new LocalListener(() -> 7465), clock, skills,
      memories, masker);
  private final ActiveRun run = new ActiveRun("run", null, new PermissionBroker(Mode.EDIT, null), null);
  private final Instant start = Instant.parse("2026-01-15T00:00:00Z");

  @Test
  void replacementExpiryAndStopInvalidateEvenAPreviouslyAuthenticatedRequest() {
    when(clock.instant()).thenReturn(start);
    var first = tickets.endpoints(run, List.of(), false).getFirst();
    var oldAccess = tickets.authenticate(first.token()).orElseThrow();
    var replacement = tickets.endpoints(run, List.of(), false).getFirst();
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
    assertThatThrownBy(() -> current.searchMemories(null, null, null)).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> current.storeMemory(null, "old", "3")).isInstanceOf(ProblemException.class);
    verifyNoInteractions(rows, trackers, skills, memories);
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
    var previous = tickets.authenticate(tickets.endpoints(asking, List.of(), false).getFirst().token()).orElseThrow();
    var current = tickets.authenticate(tickets.endpoints(asking, List.of(), false).getFirst().token()).orElseThrow();
    try {
      var first = CompletableFuture.supplyAsync(() -> current.comment("PAY-1", "Reviewed", "1"));
      awaitPermission(broker, "perm:first");
      previous.cancelWrite("1");
      broker.answer("perm:first", "allow");
      first.get(5, TimeUnit.SECONDS);
      verify(trackers).runComment("jira", "PAY", "PAY-1", "Reviewed");

      var second = CompletableFuture.supplyAsync(() -> current.comment("PAY-1", "Withdrawn", "1"));
      awaitPermission(broker, "perm:second");
      current.cancelWrite("1");
      assertThatThrownBy(() -> second.get(5, TimeUnit.SECONDS)).hasCauseInstanceOf(ProblemException.class)
          .hasRootCauseMessage("The client cancelled this comment.");
      assertThat(broker.anyWaiting()).isFalse();
      assertThatThrownBy(() -> broker.answer("perm:second", "allow")).isInstanceOf(ProblemException.class);
      org.mockito.Mockito.verifyNoMoreInteractions(trackers);
    } finally {
      broker.endAll("Test ended.");
    }
  }

  @Test
  void memoryOperationsUseOnlyRepositoriesOfTheSignedRunAndMaskBeforeStoring() {
    when(clock.instant()).thenReturn(start);
    var access = tickets.authenticate(tickets.endpoints(run, List.of(), false).getFirst().token()).orElseThrow();
    var row = workingRow("run", "edit");
    var backend = new RunRepository("backend-id", "/repos/server", "/work/1-server", "task", "main", "abc");
    var client = new RunRepository("client-id", "/repos/client", "/work/2-client", "task", "main", "abc");
    when(row.getRepositories()).thenReturn(RunWorkspace.encode(List.of(backend, client)));
    assertThatThrownBy(() -> access.searchMemories(null, null, null)).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> access.storeMemory("../other", "note", "1")).isInstanceOf(ProblemException.class);
    verifyNoInteractions(memories);
    access.storeMemory("2-client", "Authorization: Bearer abcdef1234567890abcdef1234567890", "2");
    var saved = ArgumentCaptor.forClass(String.class);
    verify(memories).store(same(row), eq(client), saved.capture());
    assertThat(saved.getValue()).contains(Masker.MASK).doesNotContain("abcdef1234567890");
    access.searchMemories("1-server", "failure", "PAY-1");
    verify(memories).search(row, backend, "failure", "PAY-1", AgentMemories.MAX_RESULTS);
  }

  @Test
  void memoryContentLimitCountsUnicodeCodePoints() {
    when(clock.instant()).thenReturn(start);
    var access = tickets.authenticate(tickets.endpoints(run, List.of(), false).getFirst().token()).orElseThrow();
    var row = workingRow("run", "edit");
    when(row.getFolder()).thenReturn("/repos/server");
    when(row.getWorktree()).thenReturn("/work/task");
    String note = "📋".repeat(RunTickets.MAX_MEMORY_CONTENT);
    access.storeMemory(null, note, "1");
    verify(memories).store(row, RunWorkspace.repositories(row).getFirst(), note);
    assertThatThrownBy(() -> access.storeMemory(null, note + "x", "2")).isInstanceOf(ProblemException.class);
  }

  @Test
  void askModeRequiresFreshAccessAfterApprovalAndAllowsReadsInTheOnlyRepository() throws Exception {
    when(clock.instant()).thenReturn(start);
    PermissionBroker broker = new PermissionBroker(Mode.ASK, null);
    ItemWriter items = mock(ItemWriter.class);
    when(items.agentId(anyString())).thenCallRealMethod();
    ActiveRun asking = spy(new ActiveRun("asking", items, broker, mock(ActiveRun.Host.class)));
    when(asking.nextId("store-memory")).thenReturn("approval");
    var row = workingRow("asking", "ask");
    when(row.getFolder()).thenReturn("/repos/server");
    when(row.getWorktree()).thenReturn("/work/task");
    var repo = RunWorkspace.repositories(row).getFirst();
    var access = tickets.authenticate(tickets.endpoints(asking, List.of(), false).getFirst().token()).orElseThrow();
    access.searchMemories(null, null, null);
    verify(memories).search(row, repo, null, null, AgentMemories.MAX_RESULTS);
    try {
      var pending = CompletableFuture.supplyAsync(() -> access.storeMemory(null, "remember", "1"));
      awaitPermission(broker, "perm:approval");
      tickets.close(asking);
      broker.answer("perm:approval", "allow");
      assertThatThrownBy(() -> pending.get(5, TimeUnit.SECONDS)).hasCauseInstanceOf(ProblemException.class);
      org.mockito.Mockito.verifyNoMoreInteractions(memories);
    } finally {
      broker.endAll("Test ended.");
    }
  }

  private DevelopmentRunEntity workingRow(String id, String mode) {
    var row = mock(DevelopmentRunEntity.class);
    when(rows.get(id)).thenReturn(row);
    when(rows.verified(row)).thenReturn(true);
    when(row.getState()).thenReturn("working");
    when(row.getScopeKey()).thenReturn("PAY");
    when(row.getConnectionId()).thenReturn("jira");
    when(row.getMode()).thenReturn(mode);
    return row;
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
    var access = tickets.authenticate(tickets.endpoints(run, List.of(), false).getFirst().token()).orElseThrow();
    var row = mock(DevelopmentRunEntity.class);
    when(rows.get("run")).thenReturn(row);
    when(rows.verified(row)).thenReturn(false);
    assertThatThrownBy(() -> access.searchMemories(null, null, null)).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> access.storeMemory(null, "note", "1")).isInstanceOf(ProblemException.class);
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
    verifyNoInteractions(trackers, skills, memories);
  }
}
