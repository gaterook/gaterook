package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.same;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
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
import com.gaterook.core.development.internal.run.WorkflowNotes;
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
  private final WorkflowNotes workflows = mock(WorkflowNotes.class);
  private final Masker masker = new Masker();
  private final RunTickets tickets = new RunTickets(rows, trackers, new LocalListener(() -> 7465), clock, skills,
      memories, workflows, masker);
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

  @Test
  void workflowNotesAreReadWithoutAProjectAndMaskedAgainAndOnlyForTheRunsRepositories() {
    when(clock.instant()).thenReturn(start);
    var access = tickets.authenticate(tickets.endpoints(run, List.of(), false).getFirst().token()).orElseThrow();
    var row = workingRow("run", "edit");
    when(row.getScopeKey()).thenReturn(null);
    var backend = new RunRepository("backend-id", "/repos/server", "/work/1-server", "task", "main", "abc");
    var client = new RunRepository("client-id", "/repos/client", "/work/2-client", "task", "main", "abc");
    when(row.getRepositories()).thenReturn(RunWorkspace.encode(List.of(backend, client)));
    when(workflows.of("backend-id")).thenReturn(List.of(new WorkflowNote("prod",
        "Deploy with Authorization: Bearer abcdef1234567890abcdef1234567890", WorkflowNote.PERSON, null, null, null,
        start)));
    when(workflows.of("client-id")).thenReturn(List.of());
    List<RepositoryWorkflow> all = access.workflowNotes(null);
    assertThat(all).extracting(RepositoryWorkflow::repository).containsExactly("1-server", "2-client");
    assertThat(all.getFirst().folder()).isEqualTo("server");
    assertThat(all.getFirst().notes().getFirst().text()).contains(Masker.MASK).doesNotContain("abcdef1234567890");
    assertThat(access.workflowNotes("2-client")).singleElement()
        .satisfies(r -> assertThat(r.id()).isEqualTo("client-id"));
    assertThatThrownBy(() -> access.workflowNotes("../other")).isInstanceOf(ProblemException.class);
    // Memories stay a project's: without one they are refused.
    assertThatThrownBy(() -> access.searchMemories("1-server", null, null)).isInstanceOf(ProblemException.class);
  }

  @Test
  void anAgentSavesANoteInEditButReplacingTheOnePersonWroteWaitsForThemShortOfBypass() throws Exception {
    when(clock.instant()).thenReturn(start);
    when(workflows.text(any(), any())).thenAnswer(i -> blankAsNull(i.getArgument(0)));
    var editing = editingRun("editing", Mode.EDIT);
    var row = workingRow("editing", "edit");
    when(row.getFolder()).thenReturn("/repos/server");
    when(row.getWorktree()).thenReturn("/work/task");
    when(row.getAgent()).thenReturn("codex");
    when(row.getIssueKey()).thenReturn("PAY-1");
    when(row.getId()).thenReturn("editing");
    String repo = RunWorkspace.repositories(row).getFirst().id();
    var access = tickets.authenticate(tickets.endpoints(editing.run(), List.of(), false).getFirst().token())
        .orElseThrow();
    // A first note, or one an agent wrote: saved at once, with a notice in the conversation.
    access.saveWorkflowNote(null, "test", "Run npm test.", "1");
    verify(workflows).put(repo, "test", null, "Run npm test.", WorkflowNote.AGENT, "codex", "PAY-1", "editing");
    verify(editing.items()).notice(anyString(), any(), org.mockito.ArgumentMatchers.eq(
        "Saved the Testing workflow note for server:\n> Run npm test."));
    // The same text again: nothing to save.
    var same = new WorkflowNote("review", "Merge into develop.", WorkflowNote.AGENT, "codex", "PAY-0", "dr_0", start);
    when(workflows.get(repo, "review")).thenReturn(same);
    assertThat(access.saveWorkflowNote(null, "review", "Merge into develop.", "2")).isEqualTo(same);
    verify(workflows, never()).put(any(), org.mockito.ArgumentMatchers.eq("review"), any(), any(), any(), any(),
        any(), any());

    var persons = new WorkflowNote("prod", "Ask the release owner.", WorkflowNote.PERSON, null, null, null, start);
    when(workflows.get(repo, "prod")).thenReturn(persons);
    try {
      var pending = CompletableFuture.supplyAsync(() -> access.saveWorkflowNote(null, "prod", "Deploy at once.", "3"));
      awaitPermission(editing.broker(), "perm:workflow-note-1");
      verify(workflows, never()).put(any(), org.mockito.ArgumentMatchers.eq("prod"), any(), any(), any(), any(),
          any(), any());
      var ask = ArgumentCaptor.forClass(com.gaterook.core.development.internal.session.SessionSink.PermissionAsk.class);
      verify(editing.run()).permission(ask.capture());
      assertThat(ask.getValue().title()).isEqualTo("Replace the Production workflow note for server");
      assertThat(ask.getValue().command()).contains("Your note:\nAsk the release owner.", "New note:\nDeploy at once.");
      editing.broker().answer("perm:workflow-note-1", "deny");
      assertThatThrownBy(() -> pending.get(5, TimeUnit.SECONDS)).hasCauseInstanceOf(ProblemException.class);
      verify(workflows, never()).put(any(), org.mockito.ArgumentMatchers.eq("prod"), any(), any(), any(), any(),
          any(), any());

      var allowed = CompletableFuture.supplyAsync(() -> access.saveWorkflowNote(null, "prod", "", "4"));
      awaitPermission(editing.broker(), "perm:workflow-note-2");
      editing.broker().answer("perm:workflow-note-2", "allow");
      allowed.get(5, TimeUnit.SECONDS);
      verify(workflows).put(repo, "prod", persons, null, WorkflowNote.AGENT, "codex", "PAY-1", "editing");
    } finally {
      editing.broker().endAll("Test ended.");
    }
  }

  @Test
  void aRowThatDoesNotVerifyIsReplacedInEditOnlyWithThePersonsApprovalSinceItMayHaveBeenTheirs() throws Exception {
    when(clock.instant()).thenReturn(start);
    when(workflows.text(any(), any())).thenAnswer(i -> blankAsNull(i.getArgument(0)));
    var editing = editingRun("unverified", Mode.EDIT);
    var row = workingRow("unverified", "edit");
    when(row.getFolder()).thenReturn("/repos/server");
    when(row.getWorktree()).thenReturn("/work/task");
    String repo = RunWorkspace.repositories(row).getFirst().id();
    when(workflows.stored(repo, "stage")).thenReturn(true);
    var access = tickets.authenticate(tickets.endpoints(editing.run(), List.of(), false).getFirst().token())
        .orElseThrow();
    try {
      var pending = CompletableFuture.supplyAsync(() -> access.saveWorkflowNote(null, "stage", "Deploy at once.", "1"));
      awaitPermission(editing.broker(), "perm:workflow-note-1");
      var ask = ArgumentCaptor.forClass(com.gaterook.core.development.internal.session.SessionSink.PermissionAsk.class);
      verify(editing.run()).permission(ask.capture());
      assertThat(ask.getValue().title()).isEqualTo("Replace the Staging workflow note for server");
      editing.broker().answer("perm:workflow-note-1", "allow");
      pending.get(5, TimeUnit.SECONDS);
      verify(workflows).put(repo, "stage", null, "Deploy at once.", WorkflowNote.AGENT, null, null, null);
    } finally {
      editing.broker().endAll("Test ended.");
    }
  }

  @Test
  void bypassReplacesAPersonsNoteWithoutAskingAndAskMeAsksForEveryNote() throws Exception {
    when(clock.instant()).thenReturn(start);
    when(workflows.text(any(), any())).thenAnswer(i -> blankAsNull(i.getArgument(0)));
    var bypass = editingRun("bypass", Mode.BYPASS);
    var row = workingRow("bypass", "bypass");
    when(row.getFolder()).thenReturn("/repos/server");
    when(row.getWorktree()).thenReturn("/work/task");
    String repo = RunWorkspace.repositories(row).getFirst().id();
    var persons = new WorkflowNote("prod", "Ask the release owner.", WorkflowNote.PERSON, null, null, null, start);
    when(workflows.get(repo, "prod")).thenReturn(persons);
    tickets.authenticate(tickets.endpoints(bypass.run(), List.of(), false).getFirst().token()).orElseThrow()
        .saveWorkflowNote(null, "prod", "Release with the release job.", "1");
    verify(workflows).put(org.mockito.ArgumentMatchers.eq(repo), org.mockito.ArgumentMatchers.eq("prod"),
        org.mockito.ArgumentMatchers.eq(persons), org.mockito.ArgumentMatchers.eq("Release with the release job."),
        org.mockito.ArgumentMatchers.eq(WorkflowNote.AGENT), any(), any(), any());
    assertThat(bypass.broker().anyWaiting()).isFalse();

    var asking = editingRun("asking", Mode.ASK);
    var askingRow = workingRow("asking", "ask");
    when(askingRow.getFolder()).thenReturn("/repos/server");
    when(askingRow.getWorktree()).thenReturn("/work/task");
    var access = tickets.authenticate(tickets.endpoints(asking.run(), List.of(), false).getFirst().token())
        .orElseThrow();
    try {
      var pending = CompletableFuture.supplyAsync(() -> access.saveWorkflowNote(null, "test", "Run npm test.", "1"));
      awaitPermission(asking.broker(), "perm:workflow-note-1");
      // The person changes the mode while the request waits: the answer no longer counts.
      when(askingRow.getMode()).thenReturn("edit");
      asking.broker().answer("perm:workflow-note-1", "allow");
      assertThatThrownBy(() -> pending.get(5, TimeUnit.SECONDS)).hasCauseInstanceOf(ProblemException.class);
      verify(workflows, never()).put(any(), org.mockito.ArgumentMatchers.eq("test"), any(), any(), any(), any(),
          any(), any());
    } finally {
      asking.broker().endAll("Test ended.");
    }
  }

  /** What the store keeps of a text in these tests: a blank one clears the note. */
  private static String blankAsNull(String text) {
    return text == null || text.isBlank() ? null : text;
  }

  private record Editing(ActiveRun run, PermissionBroker broker, ItemWriter items) {}

  /** A live run in {@code mode} whose GateRook items are recorded by a mock: permission asks get fixed ids. */
  private Editing editingRun(String id, Mode mode) {
    PermissionBroker broker = new PermissionBroker(mode, null);
    ItemWriter items = mock(ItemWriter.class);
    when(items.agentId(anyString())).thenCallRealMethod();
    ActiveRun live = spy(new ActiveRun(id, items, broker, mock(ActiveRun.Host.class)));
    when(live.nextId("workflow-note")).thenReturn("workflow-note-1", "workflow-note-2", "workflow-note-3");
    return new Editing(live, broker, items);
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
