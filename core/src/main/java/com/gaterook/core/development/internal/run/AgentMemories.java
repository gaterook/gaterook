package com.gaterook.core.development.internal.run;

import com.gaterook.core.development.AgentMemory;
import com.gaterook.core.development.RunRepository;
import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.platform.Ids;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.RowMac;
import java.time.Clock;
import java.time.Instant;
import java.util.List;
import javax.sql.DataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import tools.jackson.databind.node.ObjectNode;

/** Cross-run notes. The caller resolves the repository from the live run's verified workspace. */
@Component
public class AgentMemories {
  public static final int MAX_TEXT = 4000;
  public static final int MAX_QUERY = 200;
  public static final int MAX_RESULTS = 20;
  private static final String TABLE = "agent_memory";
  private final JdbcTemplate jdbc;
  private final RowMac mac;
  private final IntegrityAlerts alerts;
  private final Clock clock;

  public AgentMemories(DataSource database, RowMac mac, IntegrityAlerts alerts, Clock clock) {
    this.jdbc = new JdbcTemplate(database);
    this.mac = mac;
    this.alerts = alerts;
    this.clock = clock;
  }

  public AgentMemory store(DevelopmentRunEntity run, RunRepository repository, String text) {
    if (text == null || text.isBlank() || text.codePointCount(0, text.length()) > MAX_TEXT) {
      throw ProblemException.unprocessable("Invalid memory", "Provide a nonblank note of at most " + MAX_TEXT
          + " characters.", "/content");
    }
    var note = new AgentMemory(Ids.next("mem_"), repository.id(), run.getScopeKey(), run.getIssueKey(),
        run.getId(), run.getAgent(), Instant.ofEpochMilli(clock.millis()), text);
    String connection = run.getConnectionId();
    byte[] signature = mac.sign(TABLE, note.id(), 0, fields(connection, note));
    jdbc.update("""
        INSERT INTO agent_memory (id, connection_id, project, repository_id, issue_key, run_id, agent,
            created_at, note_text, mac) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, note.id(), connection, note.project(), note.repositoryId(), note.issueKey(), note.runId(),
        note.agent(), note.createdAt().toEpochMilli(), note.text(), signature);
    return note;
  }

  public List<AgentMemory> search(DevelopmentRunEntity run, RunRepository repository, String query, String issueKey,
      int limit) {
    if (limit < 1 || limit > MAX_RESULTS || (query != null && query.codePointCount(0, query.length()) > MAX_QUERY)
        || (issueKey != null && issueKey.length() > 160)) {
      throw ProblemException.unprocessable("Invalid memory search",
          "Use a shorter filter and a valid result limit.", null);
    }
    String connection = run.getConnectionId();
    return jdbc.query("""
        SELECT id, project, repository_id, issue_key, run_id, agent, created_at, note_text, mac
        FROM agent_memory WHERE connection_id = ? AND project = ? AND repository_id = ?
          AND (? IS NULL OR issue_key = ?) AND instr(lower(note_text), lower(?)) > 0
        ORDER BY created_at DESC, id LIMIT ?
        """, (rs, row) -> {
          var note = new AgentMemory(rs.getString("id"), rs.getString("repository_id"), rs.getString("project"),
              rs.getString("issue_key"), rs.getString("run_id"), rs.getString("agent"),
              Instant.ofEpochMilli(rs.getLong("created_at")), rs.getString("note_text"));
          if (!mac.verify(TABLE, note.id(), 0, fields(connection, note), rs.getBytes("mac"))) {
            alerts.report("agent-memory", note.id(), "Agent memory", "agent memory row");
            throw ProblemException.conflict("Changed outside GateRook",
                "A stored agent memory failed its integrity check.");
          }
          return note;
        }, connection, run.getScopeKey(), repository.id(), issueKey, issueKey, query == null ? "" : query, limit);
  }

  private ObjectNode fields(String connection, AgentMemory note) {
    return mac.fields().put("connection", connection).put("project", note.project())
        .put("repository", note.repositoryId()).put("issue", note.issueKey()).put("run", note.runId()).put("agent", note.agent())
        .put("createdAt", note.createdAt().toEpochMilli()).put("text", note.text());
  }
}
