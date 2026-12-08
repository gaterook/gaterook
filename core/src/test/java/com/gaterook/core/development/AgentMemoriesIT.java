package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.run.AgentMemories;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.testfixtures.TestCore;
import java.nio.file.Path;
import java.time.Instant;
import org.junit.jupiter.api.Test;

class AgentMemoriesIT {
  private static final RunRepository API = repository("api");
  private static final RunRepository WEB = repository("web");

  @Test
  void notesSurviveRestartAndRecallIsLimitedToTheSameConnectionProjectAndRepository() {
    var writer = run("tracker", "PAY", "PAY-1", "codex");
    var reader = run("tracker", "PAY", "PAY-2", "claude-code");
    AgentMemory note;
    Path home;
    try (TestCore core = TestCore.start("agent-memory")) {
      home = core.home();
      var memories = core.bean(AgentMemories.class);
      note = memories.store(writer, API, "Use a 50%_margin for imports");
      memories.store(reader, API, "Use a wider margin");
      memories.store(writer, WEB, "50%_margin for the web");
      memories.store(run("tracker", "OPS", "OPS-1", "codex"), API, "50%_margin other project");
      memories.store(run("other", "PAY", "PAY-1", "codex"), API, "50%_margin other tracker");
    }
    try (TestCore core = TestCore.reopen(home)) {
      var memories = core.bean(AgentMemories.class);
      assertThat(memories.search(reader, API, "%_MARGIN", null, 20)).containsExactly(note);
      assertThat(memories.search(reader, API, null, "PAY-1", 20)).containsExactly(note);
      assertThat(memories.search(reader, API, null, null, 1)).hasSize(1);
      assertThat(note.runId()).isEqualTo(writer.getId());
      assertThat(note.agent()).isEqualTo("codex");
      assertThat(note.issueKey()).isEqualTo("PAY-1");
    }
  }

  @Test
  void aRowCopiedToAnotherRepositoryCannotBeRecalledThere() {
    try (TestCore core = TestCore.start("agent-memory-integrity")) {
      var memories = core.bean(AgentMemories.class);
      var run = run("tracker", "PAY", "PAY-1", "claude-code");
      var note = memories.store(run, API, "Scoped information");
      core.jdbc().update(
          "UPDATE agent_memory SET repository_id = ? WHERE id = ?", WEB.id(), note.id());
      assertThatThrownBy(() -> memories.search(run, WEB, null, null, 20))
          .isInstanceOf(ProblemException.class);
    }
  }

  private static DevelopmentRunEntity run(String connection, String scope, String issue, String agent) {
    return new DevelopmentRunEntity(connection, "jira", issue, null, "Example", scope, "/repo", agent, null,
        "edit", null, null, "task", "main", "[]", Instant.now());
  }

  private static RunRepository repository(String id) {
    return new RunRepository(id, "/repos/" + id, "/work/" + id, "task", "main", "sha");
  }
}
