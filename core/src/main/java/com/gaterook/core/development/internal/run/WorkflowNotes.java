package com.gaterook.core.development.internal.run;

import com.gaterook.core.development.WorkflowNote;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.MaskPolicy;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.RowMac;
import com.gaterook.core.platform.Taint;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import javax.sql.DataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.node.ObjectNode;

/**
 * The workflow notes of each repository ({@link WorkflowNote}), kept by the repository's folder identity, so every
 * project that uses the folder shares them. The caller resolves the repository from a verified run. A row carries a MAC
 * over its fields and version: one that doesn't verify is reported and left out, as if the note weren't there, and
 * the next write replaces it.
 */
@Component
public class WorkflowNotes {

  /** The longest note: every new conversation in the repository carries all four. */
  public static final int MAX_TEXT = 2_000;
  private static final String TABLE = "repository_workflow";

  private final JdbcTemplate jdbc;
  private final RowMac mac;
  private final IntegrityAlerts alerts;
  private final Masker masker;
  private final Clock clock;
  private final TransactionTemplate tx;

  public WorkflowNotes(DataSource database, RowMac mac, IntegrityAlerts alerts, Masker masker, Clock clock,
      PlatformTransactionManager transactions) {
    this.jdbc = new JdbcTemplate(database);
    this.mac = mac;
    this.alerts = alerts;
    this.masker = masker;
    this.clock = clock;
    this.tx = new TransactionTemplate(transactions);
  }

  /** The repository's notes that verify, in the order of {@link WorkflowNote#KINDS}. */
  public List<WorkflowNote> of(String repositoryId) {
    Map<String, WorkflowNote> found = new HashMap<>();
    jdbc.query("""
        SELECT kind, note_text, author, agent, issue_key, run_id, updated_at, version, mac
        FROM repository_workflow WHERE repository_id = ?
        """, rs -> {
          WorkflowNote note = verified(repositoryId, rs);
          if (note != null) {
            found.put(note.kind(), note);
          }
        }, repositoryId);
    return WorkflowNote.KINDS.stream().map(found::get).filter(Objects::nonNull).toList();
  }

  /** The repository's note of {@code kind} that verifies, or {@code null}. */
  public WorkflowNote get(String repositoryId, String kind) {
    String checked = kind(kind);
    return of(repositoryId).stream().filter(n -> n.kind().equals(checked)).findFirst().orElse(null);
  }

  /**
   * A note's text as it is kept ({@link NoteLines}), or {@code null} when nothing is left, which clears the note. A
   * note longer than {@link #MAX_TEXT} characters is refused, and so is one with a value that looks like a secret:
   * every later agent of the repository gets the note, and a note keeps no secret.
   */
  public String text(String text, String pointer) {
    String kept = NoteLines.kept(text);
    if (kept == null) {
      return null;
    }
    if (kept.length() > MAX_TEXT) {
      throw ProblemException.unprocessable("Note too long", "Keep a workflow note to at most "
          + String.format(Locale.ROOT, "%,d", MAX_TEXT) + " characters.", pointer);
    }
    if (masker.text(kept, new Taint(), MaskPolicy.SECRETS_ONLY).outcome().masked()) {
      throw ProblemException.unprocessable("Remove the secret", "The note holds a value that looks like a password, "
          + "token or key. Say where the credential is found instead.", pointer);
    }
    // A note read masked and saved as it reads would keep the mark and lose what was there.
    if (kept.contains(Masker.MASK)) {
      throw ProblemException.unprocessable("Replace the masked value", "The note holds " + Masker.MASK + " where a "
          + "masked value was. Say where the value is found instead.", pointer);
    }
    return kept;
  }

  /** Whether the repository has a row of {@code kind}, verified or not: one that doesn't verify may be the person's. */
  public boolean stored(String repositoryId, String kind) {
    Integer rows = jdbc.queryForObject("SELECT COUNT(*) FROM repository_workflow WHERE repository_id = ? AND kind = ?",
        Integer.class, repositoryId, kind(kind));
    return rows != null && rows > 0;
  }

  /**
   * Sets the repository's note of {@code kind} to {@code text} ({@link #text}), or removes it when {@code text} is
   * {@code null}, provided the note there is still {@code expected}, the one the writer read ({@code null} when it read
   * none), by its text and author. The same text again changes nothing, unless the person saves an agent's note as
   * theirs; an agent never takes over the person's note this way.
   *
   * @return the note now, {@code null} when there is none
   */
  public WorkflowNote put(String repositoryId, String kind, WorkflowNote expected, String text, String author,
      String agent, String issueKey, String runId) {
    String checked = kind(kind);
    if (!WorkflowNote.AGENT.equals(author) && !WorkflowNote.PERSON.equals(author)) {
      throw new IllegalArgumentException("Not a note's author: " + author);
    }
    if (text != null && (text.isBlank() || text.length() > MAX_TEXT)) {
      throw new IllegalArgumentException("Check the note's text first");
    }
    return tx.execute(s -> {
      WorkflowNote current = get(repositoryId, checked);
      if (!same(current, expected)) {
        throw ProblemException.conflict("Changed meanwhile", "This workflow note was changed in the meantime. Read it "
            + "again and try once more.");
      }
      if (text == null) {
        jdbc.update("DELETE FROM repository_workflow WHERE repository_id = ? AND kind = ?", repositoryId, checked);
        return null;
      }
      if (current != null && current.text().equals(text) && (current.author().equals(author) || current.byPerson())) {
        return current;
      }
      // A row that didn't verify is replaced; its version still only grows.
      Long stored = jdbc.query("SELECT version FROM repository_workflow WHERE repository_id = ? AND kind = ?",
          rs -> rs.next() ? rs.getLong(1) : null, repositoryId, checked);
      long version = stored == null ? 1 : stored + 1;
      boolean person = WorkflowNote.PERSON.equals(author);
      WorkflowNote note = new WorkflowNote(checked, text, author, person ? null : agent, person ? null : issueKey,
          person ? null : runId, Instant.ofEpochMilli(clock.millis()));
      byte[] signature = mac.sign(TABLE, id(repositoryId, checked), version, fields(repositoryId, note));
      jdbc.update("""
          INSERT INTO repository_workflow (repository_id, kind, note_text, author, agent, issue_key, run_id,
              updated_at, version, mac) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(repository_id, kind) DO UPDATE SET note_text = excluded.note_text, author = excluded.author,
              agent = excluded.agent, issue_key = excluded.issue_key, run_id = excluded.run_id,
              updated_at = excluded.updated_at, version = excluded.version, mac = excluded.mac
          """, repositoryId, checked, note.text(), note.author(), note.agent(), note.issueKey(), note.runId(),
          note.updatedAt().toEpochMilli(), version, signature);
      return note;
    });
  }

  /** {@code kind} when it is one of {@link WorkflowNote#KINDS}. */
  public static String kind(String kind) {
    if (kind == null || !WorkflowNote.KINDS.contains(kind)) {
      throw ProblemException.unprocessable("Workflow note", "A workflow note is review, test, stage or prod.", "/kind");
    }
    return kind;
  }

  private static boolean same(WorkflowNote current, WorkflowNote expected) {
    if (current == null || expected == null) {
      return current == expected;
    }
    return current.text().equals(expected.text()) && current.author().equals(expected.author());
  }

  private WorkflowNote verified(String repositoryId, ResultSet rs) throws SQLException {
    var note = new WorkflowNote(rs.getString("kind"), rs.getString("note_text"), rs.getString("author"),
        rs.getString("agent"), rs.getString("issue_key"), rs.getString("run_id"),
        Instant.ofEpochMilli(rs.getLong("updated_at")));
    if (!mac.verify(TABLE, id(repositoryId, note.kind()), rs.getLong("version"), fields(repositoryId, note),
        rs.getBytes("mac"))) {
      alerts.report("repository-workflow", id(repositoryId, note.kind()), "Workflow note " + note.kind(),
          "repository workflow row");
      return null;
    }
    return note;
  }

  private static String id(String repositoryId, String kind) {
    return repositoryId + "/" + kind;
  }

  private ObjectNode fields(String repositoryId, WorkflowNote note) {
    ObjectNode fields = mac.fields().put("repository", repositoryId).put("kind", note.kind()).put("text", note.text())
        .put("author", note.author()).put("updatedAt", note.updatedAt().toEpochMilli());
    if (note.agent() != null) {
      fields.put("agent", note.agent());
    }
    if (note.issueKey() != null) {
      fields.put("issue", note.issueKey());
    }
    if (note.runId() != null) {
      fields.put("run", note.runId());
    }
    return fields;
  }
}
