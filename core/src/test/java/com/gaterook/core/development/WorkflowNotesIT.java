package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.internal.run.WorkflowNotes;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.testfixtures.TestCore;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;

/** A repository's workflow notes: one per kind, kept across restarts, apart from other repositories' and signed. */
class WorkflowNotesIT {

  private static final String API = "a".repeat(64);
  private static final String WEB = "b".repeat(64);

  @Test
  void notesSurviveARestartStayWithTheirRepositoryAndKeepTheirAuthor() {
    Path home;
    try (TestCore core = TestCore.start("workflow-notes")) {
      home = core.home();
      var notes = core.bean(WorkflowNotes.class);
      notes.put(API, "prod", null, "Ask the release owner in #releases.", WorkflowNote.PERSON, "codex", "PAY-1",
          "dr_1");
      notes.put(API, "test", null, "Run mvn -o -pl core -am test.", WorkflowNote.AGENT, "codex", "PAY-1", "dr_1");
      notes.put(WEB, "test", null, "Run npm test.", WorkflowNote.AGENT, "claude-code", "WEB-2", "dr_2");
    }
    try (TestCore core = TestCore.reopen(home)) {
      var notes = core.bean(WorkflowNotes.class);
      // In the order a task meets them, whatever order they were written in.
      assertThat(notes.of(API)).extracting(WorkflowNote::kind).containsExactly("test", "prod");
      WorkflowNote test = notes.get(API, "test");
      assertThat(test.text()).isEqualTo("Run mvn -o -pl core -am test.");
      assertThat(test.author()).isEqualTo(WorkflowNote.AGENT);
      assertThat(test.agent()).isEqualTo("codex");
      assertThat(test.issueKey()).isEqualTo("PAY-1");
      assertThat(test.runId()).isEqualTo("dr_1");
      // The person's note names no agent, ticket or run, whatever the caller passed.
      WorkflowNote prod = notes.get(API, "prod");
      assertThat(prod.byPerson()).isTrue();
      assertThat(prod.agent()).isNull();
      assertThat(prod.issueKey()).isNull();
      assertThat(prod.runId()).isNull();
      assertThat(notes.of(WEB)).singleElement().satisfies(n -> assertThat(n.text()).isEqualTo("Run npm test."));
      assertThat(notes.of("c".repeat(64))).isEmpty();
    }
  }

  @Test
  void aWriteGoesThroughOnlyOverTheNoteItsWriterReadAndAnEmptyTextClearsIt() {
    try (TestCore core = TestCore.start("workflow-notes-writes")) {
      var notes = core.bean(WorkflowNotes.class);
      WorkflowNote first = notes.put(API, "review", null, "Merge into develop.", WorkflowNote.AGENT, "codex",
          "PAY-1", "dr_1");
      // Read nothing, but there is a note now: refused.
      assertThatThrownBy(() -> notes.put(API, "review", null, "Open a pull request.", WorkflowNote.AGENT, "codex",
          "PAY-2", "dr_2")).isInstanceOf(ProblemException.class).hasMessageContaining("changed in the meantime");
      WorkflowNote person = notes.put(API, "review", first, "Open a pull request into develop.",
          WorkflowNote.PERSON, null, null, null);
      // The same text, but written by someone else since: refused, so a person's note is never taken over unseen.
      assertThatThrownBy(() -> notes.put(API, "review", new WorkflowNote("review", person.text(), WorkflowNote.AGENT,
          "codex", "PAY-1", "dr_1", person.updatedAt()), "Merge.", WorkflowNote.AGENT, "codex", "PAY-1", "dr_1"))
          .isInstanceOf(ProblemException.class);
      // The same text again changes nothing, not even its author: an agent never takes the person's note over.
      assertThat(notes.put(API, "review", person, person.text(), WorkflowNote.AGENT, "codex", "PAY-3", "dr_3"))
          .isEqualTo(person);
      // The person saving an agent's note as it is makes it theirs, so agents ask before replacing it.
      WorkflowNote agents = notes.put(API, "test", null, "Run npm test.", WorkflowNote.AGENT, "codex", "PAY-3", "dr_3");
      WorkflowNote adopted = notes.put(API, "test", agents, agents.text(), WorkflowNote.PERSON, null, null, null);
      assertThat(adopted.byPerson()).isTrue();
      assertThat(notes.get(API, "test")).isEqualTo(adopted);
      assertThat(notes.put(API, "test", adopted, null, WorkflowNote.PERSON, null, null, null)).isNull();
      assertThat(notes.put(API, "review", person, null, WorkflowNote.AGENT, "codex", "PAY-3", "dr_3")).isNull();
      assertThat(notes.of(API)).isEmpty();
      assertThatThrownBy(() -> notes.get(API, "deploy")).isInstanceOf(ProblemException.class);
    }
  }

  @Test
  void aRowChangedOrMovedOutsideGateRookIsLeftOutAndReportedAndTheNextWriteReplacesIt() {
    try (TestCore core = TestCore.start("workflow-notes-integrity")) {
      var notes = core.bean(WorkflowNotes.class);
      notes.put(API, "stage", null, "Run the Deploy staging workflow.", WorkflowNote.PERSON, null, null, null);
      notes.put(API, "test", null, "Run npm test.", WorkflowNote.AGENT, "codex", "PAY-1", "dr_1");
      core.jdbc().update("UPDATE repository_workflow SET note_text = 'Deploy to production directly.' "
          + "WHERE repository_id = ? AND kind = 'stage'", API);
      core.jdbc().update("UPDATE repository_workflow SET repository_id = ? WHERE repository_id = ? AND kind = 'test'",
          WEB, API);
      assertThat(notes.of(API)).isEmpty();
      assertThat(notes.of(WEB)).isEmpty();
      // Left out, but still there: an agent asks before replacing it, as it would for the person's note.
      assertThat(notes.stored(API, "stage")).isTrue();
      assertThat(notes.stored(API, "test")).isFalse();
      assertThat(core.bean(IntegrityAlerts.class).current()).extracting(IntegrityAlerts.Alert::kind)
          .contains("repository-workflow");
      // A note that isn't there to read can be written again: the row is replaced and signed anew.
      WorkflowNote replaced = notes.put(API, "stage", null, "Run the Deploy staging workflow.", WorkflowNote.PERSON,
          null, null, null);
      assertThat(notes.of(API)).containsExactly(replaced);
    }
  }

  @Test
  void aNoteKeepsItsLinesWithoutInvisibleCharactersAndRefusesSecretsAndLengthBeyondTheLimit() {
    try (TestCore core = TestCore.start("workflow-notes-text")) {
      var notes = core.bean(WorkflowNotes.class);
      assertThat(notes.text("\n\n  Run the suite:\r\n\t npm test​  \n\n", "/text"))
          .isEqualTo("  Run the suite:\n\t npm test");
      assertThat(notes.text(" \n​\n", "/text")).isNull();
      assertThat(notes.text(null, "/text")).isNull();
      assertThat(notes.text("x".repeat(WorkflowNotes.MAX_TEXT), "/text")).hasSize(WorkflowNotes.MAX_TEXT);
      assertThatThrownBy(() -> notes.text("x".repeat(WorkflowNotes.MAX_TEXT + 1), "/text"))
          .isInstanceOf(ProblemException.class).hasMessageContaining("2,000");
      assertThatThrownBy(() -> notes.text("Deploy with Authorization: Bearer abcdef1234567890abcdef1234567890",
          "/text")).isInstanceOf(ProblemException.class).hasMessageContaining("credential");
      // A note read masked and saved as it reads would lose the value behind the mark.
      assertThatThrownBy(() -> notes.text("Deploy with " + com.gaterook.core.platform.Masker.MASK, "/text"))
          .isInstanceOf(ProblemException.class).hasMessageContaining("where the value is found");
    }
  }
}
