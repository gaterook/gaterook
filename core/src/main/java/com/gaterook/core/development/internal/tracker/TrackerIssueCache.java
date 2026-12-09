package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.ConnectionView;
import com.gaterook.core.development.Issue;
import com.gaterook.core.development.IssuePage;
import com.gaterook.core.development.IssueSort;
import com.gaterook.core.development.IssueTransition;
import com.gaterook.core.development.Trackers.CachedIssues;
import com.gaterook.core.development.Trackers.IssueList;
import com.gaterook.core.platform.CanonicalJson;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.RowMac;
import com.gaterook.core.secrets.SecretOwner;
import com.gaterook.core.secrets.SecretService;
import com.gaterook.core.secrets.SecretVersionChanged;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import javax.sql.DataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.event.TransactionPhase;
import org.springframework.transaction.event.TransactionalEventListener;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/** Local copies of the ticket summaries a verified connection actually returned to Tasks. */
@Component
public class TrackerIssueCache {
  private static final String TABLE = "tracker_issue_cache";
  private static final int MAX_ITEMS = 1000;
  private final JdbcTemplate jdbc;
  private final JsonMapper json;
  private final RowMac mac;
  private final Clock clock;
  private final SecretService secrets;

  public TrackerIssueCache(DataSource database, JsonMapper json, RowMac mac, Clock clock, SecretService secrets) {
    this.jdbc = new JdbcTemplate(database);
    this.json = json;
    this.mac = mac;
    this.clock = clock;
    this.secrets = secrets;
  }

  public record Read(String id, long version, String slot, String generation, long number, String queryHash,
      IssueSort sort) {}

  /** Reserve the write before the HTTP request, leaving the previous successful snapshot readable. */
  public Read begin(String id, long version, IssueList list, String text, IssueSort sort) {
    boolean search = searchable(list) && !text.isEmpty();
    String slot = list.name() + (search ? "_SEARCH" : "");
    String queryHash = hash(search ? text : "");
    return jdbc.query("""
        INSERT INTO tracker_issue_cache(connection_id, slot, generation, request_number)
        SELECT id, ?, ?, 1 FROM tracker_connection WHERE id = ? AND version = ?
        ON CONFLICT(connection_id, slot) DO UPDATE SET request_number = request_number + 1
        RETURNING generation, request_number
        """, rs -> {
      if (!rs.next()) throw changed();
      return new Read(id, version, slot, rs.getString(1), rs.getLong(2), queryHash, sort);
    }, slot, UUID.randomUUID().toString(), id, version);
  }

  /** The account's own lists, open or done, take no search text; the others are searches. */
  private static boolean searchable(IssueList list) {
    return list != IssueList.MINE && list != IssueList.DONE;
  }

  public void save(Read read, String cursor, IssuePage page) {
    var items = new LinkedHashMap<String, Issue>();
    if (cursor != null) {
      Snapshot prior = snapshot(read.id(), read.version(), read.slot());
      if (prior == null || !hash(cursor).equals(prior.nextHash()) || !read.queryHash().equals(prior.queryHash())
          || read.sort() != prior.sort()) {
        // A valid provider cursor may have come from an older list. Its page must not extend a newer snapshot.
        requireCurrent(read);
        return;
      }
      prior.items().forEach(i -> items.put(i.key(), i));
    }
    for (Issue i : page.items()) {
      if (!read.id().equals(i.connectionId()) || i.key() == null) continue;
      if (items.size() < MAX_ITEMS || items.containsKey(i.key())) {
        // Details are read live. Avatar handles belong to the provider's short-lived in-memory index.
        items.put(i.key(), new Issue(i.connectionId(), i.key(), i.title(), i.status(), i.priority(), i.assignee(),
            i.url(), i.updatedAt(), null, i.projectKey(), i.projectName(), i.type(), i.statusCategory(), i.createdAt(),
            i.sprints(), null, i.openAndUnassigned()));
      }
    }
    String payload = json.writeValueAsString(items.values());
    long synced = clock.millis();
    String next = page.next() == null ? null : hash(page.next());
    var fields = fields(read.queryHash(), read.sort().name(), next, synced, payload);
    byte[] signature = mac.sign(TABLE, read.id() + "/" + read.slot(), read.version(), fields);
    int written = jdbc.update("""
        UPDATE tracker_issue_cache SET connection_version = ?, query_hash = ?, list_sort = ?, next_hash = ?,
          synced_at = ?, items = ?, mac = ?, completed_request = ?
          WHERE connection_id = ? AND slot = ? AND generation = ? AND request_number = ?
          AND EXISTS (SELECT 1 FROM tracker_connection WHERE id = ? AND version = ?)
        """, read.version(), read.queryHash(), read.sort().name(), next, synced, payload, signature, read.number(),
        read.id(), read.slot(), read.generation(), read.number(), read.id(), read.version());
    if (written == 0) requireCurrent(read);
  }

  /** A newer request for the same view may own the next save. Both callers can still use their live responses. */
  private void requireCurrent(Read read) {
    boolean valid = Boolean.TRUE.equals(jdbc.queryForObject("""
        SELECT EXISTS(SELECT 1 FROM tracker_issue_cache c JOIN tracker_connection t ON t.id = c.connection_id
          WHERE c.connection_id = ? AND c.slot = ? AND c.generation = ? AND t.version = ?)
        """, Boolean.class, read.id(), read.slot(), read.generation(), read.version()));
    if (!valid) throw changed();
  }

  /** Forget all lists on access loss, unless a later request has already confirmed access to the same list. */
  public void refused(Read read) {
    jdbc.update("""
        DELETE FROM tracker_issue_cache WHERE connection_id = ? AND EXISTS (
          SELECT 1 FROM tracker_issue_cache c JOIN tracker_connection t ON t.id = c.connection_id
          WHERE c.connection_id = ? AND c.slot = ? AND c.generation = ? AND t.version = ?
            AND (c.completed_request IS NULL OR c.completed_request <= ?))
        """, read.id(), read.id(), read.slot(), read.generation(), read.version(), read.number());
  }

  private static ProblemException changed() {
    return ProblemException.conflict("Ticket list changed", "Reload the list for the current connection.");
  }

  public void clear(String connection) {
    jdbc.update("DELETE FROM tracker_issue_cache WHERE connection_id = ?", connection);
  }

  @TransactionalEventListener(phase = TransactionPhase.BEFORE_COMMIT)
  public void onCredentialChange(SecretVersionChanged event) {
    if (event.owner().kind() == SecretOwner.Kind.TRACKER) clear(event.owner().id());
  }

  /**
   * A field of the issue changed: fence pre-edit responses and leave it out of every list until the tracker lists it
   * again, since a summary, an assignee or a custom filter's field can change which lists it belongs to.
   */
  @Transactional
  public void issueChanged(String id, String key) {
    statusChanged(id, key, null);
  }

  /** Fence pre-edit responses. Keep other tickets, and retain the changed ticket only in lists it still belongs to. */
  @Transactional
  public void statusChanged(String id, String key, IssueTransition transition) {
    jdbc.update("UPDATE tracker_issue_cache SET generation = ? WHERE connection_id = ?", UUID.randomUUID().toString(), id);
    record Slot(String name, long version) {}
    var slots = jdbc.query("""
        SELECT slot, connection_version FROM tracker_issue_cache WHERE connection_id = ? AND mac IS NOT NULL
        """, (rs, n) -> new Slot(rs.getString(1), rs.getLong(2)), id);
    for (var slot : slots) {
      Snapshot stored = snapshot(id, slot.version(), slot.name());
      if (stored == null || stored.items().stream().noneMatch(i -> key.equalsIgnoreCase(i.key()))) continue;
      List<Issue> items = new ArrayList<>();
      for (Issue issue : stored.items()) {
        if (!key.equalsIgnoreCase(issue.key())) {
          items.add(issue);
        } else if (transition != null && (slot.name().equals(IssueList.ALL.name())
            || slot.name().equals(IssueList.RELEASED.name()) && "released".equalsIgnoreCase(transition.status()))) {
          // Assignment, resolution, custom JQL and tracker searches must be evaluated again by the provider.
          items.add(new Issue(id, issue.key(), issue.title(), transition.status(), issue.priority(), issue.assignee(),
              issue.url(), issue.updatedAt(), null, issue.projectKey(), issue.projectName(), issue.type(),
              transition.statusCategory(), issue.createdAt(), issue.sprints(), null, false));
        }
      }
      String payload = json.writeValueAsString(items);
      var fields = fields(stored.queryHash(), stored.sort().name(), null, stored.synced(), payload);
      byte[] signature = mac.sign(TABLE, id + "/" + slot.name(), slot.version(), fields);
      jdbc.update("""
          UPDATE tracker_issue_cache SET items = ?, next_hash = NULL, mac = ? WHERE connection_id = ? AND slot = ?
          """, payload, signature, id, slot.name());
    }
  }

  @Transactional(readOnly = true)
  public CachedIssues read(ConnectionView connection, IssueList list, String query, IssueSort sort) {
    if ("changed".equals(connection.state())) {
      throw ProblemException.conflict("Changed outside GateRook", "Reconnect this ticket system to read its tickets.");
    }
    if (!"connected".equals(connection.state())) return CachedIssues.EMPTY;
    String id = connection.id();
    long version = connection.version();
    Snapshot base = snapshot(id, version, list.name());
    boolean exactSearch = false;
    if (!query.isEmpty() && searchable(list)) {
      Snapshot searched = snapshot(id, version, list.name() + "_SEARCH");
      if (searched != null && searched.queryHash().equals(hash(query))
          && (base == null || searched.synced() >= base.synced())) {
        base = searched;
        exactSearch = true;
      }
    }
    boolean derived = base == null;
    if (derived) {
      // The unfiltered GitHub All and Unassigned lists both require involves:@me. Assigned issues qualify too.
      if (list == IssueList.UNASSIGNED || list == IssueList.RELEASED && "jira".equals(connection.kind())) {
        base = snapshot(id, version, IssueList.ALL.name());
      }
      if (base == null && (list == IssueList.ALL || searchable(list) && "jira".equals(connection.kind()))) {
        base = snapshot(id, version, IssueList.MINE.name());
      }
    }
    if (base == null || !hasCredential(connection)) return CachedIssues.EMPTY;
    String needle = query.toLowerCase(Locale.ROOT);
    List<Issue> items = new ArrayList<>();
    for (Issue issue : base.items()) {
      if (list == IssueList.RELEASED && !"released".equalsIgnoreCase(issue.status())) continue;
      if (derived && list == IssueList.UNASSIGNED && !issue.openAndUnassigned()) continue;
      if (exactSearch || needle.isEmpty() || issue.key().toLowerCase(Locale.ROOT).contains(needle)
          || issue.title().toLowerCase(Locale.ROOT).contains(needle)) {
        items.add(issue);
      }
    }
    // Keep Jira's sprint phases and saved JQL order when this snapshot already has the requested order.
    if (base.sort() != sort) items.sort(sort.byDate());
    return new CachedIssues(items, Instant.ofEpochMilli(base.synced()));
  }

  private boolean hasCredential(ConnectionView connection) {
    String field = "oauth".equals(connection.auth()) ? SignInTokens.FIELD : TrackerConnections.TOKEN_FIELD;
    return secrets.hasVerifiedLocalValue(TrackerConnections.owner(connection.id()), field);
  }

  private record Snapshot(String queryHash, IssueSort sort, String nextHash, long synced, List<Issue> items) {}

  private Snapshot snapshot(String id, long version, String slot) {
    return jdbc.query("""
        SELECT query_hash, list_sort, next_hash, synced_at, items, mac FROM tracker_issue_cache
        WHERE connection_id = ? AND slot = ? AND connection_version = ?
          AND EXISTS (SELECT 1 FROM tracker_connection t WHERE t.id = connection_id AND t.version = connection_version)
        """, rs -> {
      if (!rs.next()) return null;
      String query = rs.getString(1);
      String sort = rs.getString(2);
      String next = rs.getString(3);
      long time = rs.getLong(4);
      String payload = rs.getString(5);
      if (!mac.verify(TABLE, id + "/" + slot, version, fields(query, sort, next, time, payload), rs.getBytes(6))) {
        return null;
      }
      var items = Arrays.asList(json.readValue(payload, Issue[].class));
      return new Snapshot(query, IssueSort.valueOf(sort), next, time, items);
    }, id, slot, version);
  }

  private ObjectNode fields(String query, String sort, String next, long time, String data) {
    return mac.fields().put("query", query).put("sort", sort).put("next", next).put("synced", time).put("items", data);
  }

  private static String hash(String value) {
    return CanonicalJson.sha256Hex(value.getBytes(StandardCharsets.UTF_8));
  }
}
