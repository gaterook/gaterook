package com.gaterook.core.development.internal.run;

import com.gaterook.core.development.internal.persistence.DevelopmentRunItemEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemRepository;
import com.gaterook.core.development.internal.session.RunItem;
import com.gaterook.core.platform.MaskPolicy;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.Taint;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Clock;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Consumer;
import java.util.regex.Pattern;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * Stores a run's items: one row per item id, updated in place. What the agent streams is gathered in memory and
 * written at most every flush (the run flushes every 250 ms and at each turn's end): the row holds the whole item,
 * masked as a whole each time, so a secret split across deltas is still found. Each written change takes the run's
 * next sequence number; the place of an item in the conversation is the number of its first write. The last word of a
 * text still streaming waits for the next delta. Ids that aren't plain are replaced by a hash of them.
 */
public final class ItemWriter {

  static final int MAX_TEXT = 200_000;
  private static final Pattern ID = Pattern.compile("[A-Za-z0-9:_.-]{1,120}");
  private static final JsonMapper JSON = JsonMapper.builder().build();

  /** One item as the run knows it: the raw parts, unmasked, kept in memory only. */
  private static final class Entry {
    final String id;
    final String kind;
    final ObjectNode raw = JsonNodeFactory.instance.objectNode();
    final StringBuilder text = new StringBuilder();
    boolean truncated;
    boolean done;
    boolean dirty;
    boolean stored;

    Entry(String id, String kind) {
      this.id = id;
      this.kind = kind;
    }
  }

  private final String runId;
  private final long generation;
  private final DevelopmentRunItemRepository repository;
  private final TransactionTemplate tx;
  private final Masker masker;
  private final Clock clock;
  private final Consumer<DevelopmentRunItemEntity> signContextItem;
  private final LinkedHashMap<String, Entry> entries = new LinkedHashMap<>();
  private long seq;
  private boolean dirty;

  /** @param seq the run's latest sequence number: 0 for a new run */
  public ItemWriter(String runId, long seq, DevelopmentRunItemRepository repository,
      PlatformTransactionManager transactions, Masker masker, Clock clock) {
    this(runId, seq, repository, transactions, masker, clock, 0);
  }

  public ItemWriter(String runId, long seq, DevelopmentRunItemRepository repository,
      PlatformTransactionManager transactions, Masker masker, Clock clock, long generation) {
    this(runId, seq, repository, transactions, masker, clock, generation, item -> {});
  }

  public ItemWriter(String runId, long seq, DevelopmentRunItemRepository repository,
      PlatformTransactionManager transactions, Masker masker, Clock clock, long generation,
      Consumer<DevelopmentRunItemEntity> signContextItem) {
    this.runId = runId;
    this.generation = generation;
    this.seq = seq;
    this.repository = repository;
    this.tx = new TransactionTemplate(transactions);
    this.masker = masker;
    this.clock = clock;
    this.signContextItem = signContextItem;
  }

  public long generation() {
    return generation;
  }

  /** An agent may restart its item counter at zero in every new conversation. */
  public String agentId(String raw) {
    return generation == 0 ? storedId(raw) : generation + "@" + storedId(raw);
  }

  /** Merge an agent item. Returns true when a shell command finishes, including a partial or failed command. */
  public synchronized boolean write(RunItem item) {
    switch (item) {
      case RunItem.AgentText t -> {
        Entry e = text(agentId(t.itemId()), "text", t.delta(), t.done());
        if (!t.questions().isEmpty()) {
          e.raw.set("questions", JSON.valueToTree(t.questions()));
        }
      }
      case RunItem.UserText u -> {
        Entry e = entry(agentId(u.itemId()), "user");
        putText(e.raw, "text", u.text());
        e.done = true;
        changed(e);
      }
      case RunItem.Thinking t -> text(agentId(t.itemId()), "thinking", t.delta(), t.done());
      case RunItem.ToolCall t -> {
        Entry e = entry(agentId(t.itemId()), "tool");
        boolean wasDone = e.done;
        if (t.kind() != null) {
          e.raw.put("kind", t.kind().name().toLowerCase(Locale.ROOT));
        }
        putText(e.raw, "title", t.title());
        if (t.status() != null) {
          e.raw.put("status", t.status().name().toLowerCase(Locale.ROOT));
          e.done = t.status() == RunItem.ToolStatus.COMPLETED || t.status() == RunItem.ToolStatus.FAILED
              || t.status() == RunItem.ToolStatus.STOPPED;
        }
        if (t.parent() != null) {
          e.raw.put("parent", agentId(t.parent()));
        }
        putText(e.raw, "command", t.command());
        if (t.paths() != null) {
          ArrayNode paths = e.raw.putArray("paths");
          t.paths().forEach(paths::add);
        }
        putText(e.raw, "output", t.output());
        changed(e);
        return !wasDone && e.done && "execute".equals(e.raw.path("kind").asString(""));
      }
      case RunItem.Plan p -> {
        Entry e = entry(agentId(p.itemId()), "plan");
        ArrayNode steps = e.raw.putArray("steps");
        p.steps().forEach(s -> steps.addObject().put("text", s.text()).put("status", s.status()));
        changed(e);
      }
      case RunItem.Context c -> {
        Entry e = entry(agentId(c.itemId()), "usage");
        e.raw.put("agentGeneration", generation).put("contextUsed", c.used()).put("contextWindow", c.size());
        e.done = true;
        changed(e);
      }
      case RunItem.Usage u -> {
        Entry e = entry(agentId(u.itemId()), "usage");
        if (u.inputTokens() != null) {
          e.raw.put("inputTokens", u.inputTokens());
        }
        if (u.outputTokens() != null) {
          e.raw.put("outputTokens", u.outputTokens());
        }
        if (u.costUsd() != null) {
          e.raw.put("costUsd", u.costUsd());
        }
        putText(e.raw, "limit", u.limit());
        if (u.quota() != null) {
          // Flush assigns sequence numbers in map order. A snapshot and a live limit can update different
          // existing rows in one batch. Whichever arrived last must be the latest quota in the composer.
          entries.putLast(e.id, e);
          e.raw.put("agentGeneration", generation);
          e.raw.put("plan", u.quota().plan());
          ArrayNode windows = e.raw.putArray("windows");
          for (var w : u.quota().windows()) {
            windows.addObject().put("label", w.label()).put("usedPercent", w.usedPercent()).put("resetsAt", w.resetsAt());
          }
        }
        if (u.status() != null) {
          e.raw.put("limitReached", u.status().reached());
          e.raw.put("limitScope", u.status().scope().name().toLowerCase(Locale.ROOT));
          if (u.status().resetsAt() == null) {
            e.raw.remove("limitResetsAt");
          } else {
            e.raw.put("limitResetsAt", u.status().resetsAt());
          }
        }
        e.done = true;
        changed(e);
      }
      case RunItem.Notice n -> notice(agentId(n.itemId()), n.level(), n.text());
    }
    return false;
  }

  /** A notice of GateRook's own: a warning, an error, a change of mode. */
  public synchronized void notice(String itemId, RunItem.Notice.Level level, String text) {
    Entry e = entry(itemId, "notice");
    e.raw.put("level", level.name().toLowerCase(Locale.ROOT));
    putText(e.raw, "text", text);
    e.done = true;
    changed(e);
  }

  /**
   * An item GateRook writes itself (the person's message, a permission request, a question): {@code fields} replace
   * the item's fields of the same names; the text fields among them are masked when stored.
   */
  public synchronized void put(String itemId, String kind, ObjectNode fields, boolean done) {
    Entry e = entry(itemId, kind);
    e.raw.setAll(fields);
    e.done = done;
    changed(e);
  }

  /** Include independently committed worker events in subsequent SSE notifications. */
  public synchronized void observe(long committedSeq) {
    seq = Math.max(seq, committedSeq);
  }

  /** The run's latest sequence number, written or not. */
  public synchronized long seq() {
    return seq;
  }

  /** Whether the run holds an item with this id, written by this start or an earlier one. */
  public synchronized boolean has(String itemId) {
    if (itemId == null) return false;
    String id = storedId(itemId);
    String scoped = agentId(itemId);
    // A Codex user message keeps the client-generated id supplied at turn/start.
    return entries.containsKey(scoped) || repository.existsById(new DevelopmentRunItemEntity.Key(runId, scoped))
        || (itemId.startsWith("user-") && !id.equals(scoped) && (entries.containsKey(id)
            || repository.existsById(new DevelopmentRunItemEntity.Key(runId, id))));
  }

  /** Adds a missing subagent outcome or finishes its existing row at its original position. */
  public synchronized void restoreSubagentOutcome(RunItem.ToolCall outcome) {
    if (outcome.kind() != RunItem.ToolKind.AGENT || (outcome.status() != RunItem.ToolStatus.COMPLETED
        && outcome.status() != RunItem.ToolStatus.STOPPED)) return;
    String id = agentId(outcome.itemId());
    Entry e = entries.get(id);
    if (e == null) {
      DevelopmentRunItemEntity row = repository.findById(new DevelopmentRunItemEntity.Key(runId, id)).orElse(null);
      if (row == null) {
        write(outcome);
        return;
      }
      if (row.isDone() || !"tool".equals(row.getKind())) return;
      if (!(JSON.readTree(row.getPayload()) instanceof ObjectNode payload)
          || !"tool".equals(payload.path("type").asString("")) || !"agent".equals(payload.path("kind").asString(""))) {
        return;
      }
      e = entry(id, "tool");
      e.raw.setAll(payload);
      e.stored = true;
    }
    if (e.done || !"tool".equals(e.kind) || !"agent".equals(e.raw.path("kind").asString(""))) return;
    e.raw.put("status", outcome.status().name().toLowerCase(Locale.ROOT));
    e.done = true;
    changed(e);
  }

  /** End subagent calls from this session when their process is stopped without a final provider update. */
  synchronized void stopSubagents() {
    for (Entry e : entries.values()) {
      if (subagentWorking(e)) {
        e.raw.put("status", "stopped");
        e.done = true;
        changed(e);
      }
    }
  }

  /** Whether a subagent this session started still works: its call has no outcome yet, even after the turn ended. */
  public synchronized boolean subagentWorking() {
    return entries.values().stream().anyMatch(ItemWriter::subagentWorking);
  }

  private static boolean subagentWorking(Entry e) {
    return !e.done && "tool".equals(e.kind) && "agent".equals(e.raw.path("kind").asString(""));
  }

  /** The id an item is stored under. */
  public static String storedId(String itemId) {
    if (itemId != null && ID.matcher(itemId).matches()) {
      return itemId;
    }
    try {
      byte[] d = MessageDigest.getInstance("SHA-256").digest(String.valueOf(itemId).getBytes(StandardCharsets.UTF_8));
      return "h" + HexFormat.of().formatHex(d, 0, 12);
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  /** Writes what changed since the last flush, in one transaction; whether there was anything. */
  public synchronized boolean flush() {
    if (!dirty) {
      return false;
    }
    List<Entry> changed = new ArrayList<>();
    List<String> payloads = new ArrayList<>();
    for (Entry e : entries.values()) {
      if (!e.dirty) {
        continue;
      }
      ObjectNode r = render(e);
      if (!e.stored && (e.kind.equals("text") || e.kind.equals("thinking"))
          && r.get("text").asString().isEmpty() && !r.has("questions")) {
        // Nothing to show yet: an empty thinking block, or a first word still streaming.
        e.dirty = false;
        continue;
      }
      changed.add(e);
      payloads.add(JSON.writeValueAsString(r));
    }
    if (changed.isEmpty()) {
      dirty = false;
      return false;
    }
    long[] next = {seq};
    tx.executeWithoutResult(s -> {
      // Another writer of the run (its last start, flushing as it ended) may have numbered items since.
      next[0] = Math.max(seq, repository.maxSeq(runId));
      for (int i = 0; i < changed.size(); i++) {
        Entry e = changed.get(i);
        next[0]++;
        java.time.Instant now = clock.instant();
        if (e.stored) {
          DevelopmentRunItemEntity row = repository.findById(new DevelopmentRunItemEntity.Key(runId, e.id))
              .orElse(null);
          if (row != null) {
            if (!e.kind.equals(row.getKind())) throw RunRows.changedOutside();
            row.update(next[0], payloads.get(i), e.done, now);
            signContextItem.accept(row);
            continue;
          }
        }
        DevelopmentRunItemEntity row = new DevelopmentRunItemEntity(runId, e.id, next[0], e.kind, payloads.get(i),
            e.done, now);
        signContextItem.accept(row);
        repository.save(row);
      }
    });
    seq = next[0];
    for (Entry e : changed) {
      e.dirty = false;
      e.stored = true;
    }
    dirty = false;
    return true;
  }

  private Entry text(String itemId, String kind, String delta, boolean done) {
    Entry e = entry(itemId, kind);
    if (delta != null) {
      int length = Math.min(delta.length(), MAX_TEXT - e.text.length());
      e.text.append(delta, 0, length);
      e.truncated |= length < delta.length();
    }
    e.done |= done;
    changed(e);
    return e;
  }

  /** The caller supplies a GateRook item id or one normalized by agentId. */
  private Entry entry(String id, String kind) {
    Entry e = entries.get(id);
    if (e == null || !e.kind.equals(kind)) {
      // An id reused for another kind of item becomes an item of its own.
      String unique = e == null ? id : storedId(id + "#" + kind);
      e = entries.computeIfAbsent(unique, k -> new Entry(k, kind));
    }
    return e;
  }

  private void changed(Entry e) {
    e.dirty = true;
    dirty = true;
  }

  /** The stored form: every text an agent, a tracker or a person wrote is masked. */
  private ObjectNode render(Entry e) {
    ObjectNode out = JsonNodeFactory.instance.objectNode().put("type", e.kind);
    if (e.kind.equals("text") || e.kind.equals("thinking")) {
      String text = e.done ? e.text.toString() : wholeWords(e.text);
      out.put("text", mask(text));
    }
    for (Map.Entry<String, JsonNode> f : e.raw.properties()) {
      out.set(f.getKey(), masked(f.getKey(), f.getValue()));
    }
    out.put("done", e.done);
    return out;
  }

  /** Masks user-visible text, including the names of selected skills. */
  private JsonNode masked(String field, JsonNode value) {
    boolean text = switch (field) {
      case "text", "requestText", "selectedSkills", "title", "options", "command", "output", "limit", "answer", "reason",
          "label", "header", "detail", "message" -> true;
      default -> false;
    };
    if (value.isString()) {
      return text ? JsonNodeFactory.instance.stringNode(mask(value.asString())) : value;
    }
    if (value.isArray()) {
      ArrayNode out = JsonNodeFactory.instance.arrayNode();
      for (JsonNode v : value) {
        // Paths, choices and their descriptions are texts too; steps and options mask their own texts.
        out.add(v.isString() && (field.equals("paths") || field.equals("choices") || field.equals("descriptions"))
            ? JsonNodeFactory.instance.stringNode(mask(v.asString())) : masked(field, v));
      }
      return out;
    }
    if (value.isObject()) {
      ObjectNode out = JsonNodeFactory.instance.objectNode();
      for (Map.Entry<String, JsonNode> f : value.properties()) {
        out.set(f.getKey(), masked(f.getKey(), f.getValue()));
      }
      return out;
    }
    return value;
  }

  /**
   * The text of an item still streaming, up to its last whitespace: a secret cut at the end of a delta isn't
   * recognisable yet, so its start waits in memory for the rest (a block such as a private key is masked to the end
   * of the text when it is unfinished).
   */
  private static String wholeWords(CharSequence text) {
    int end = text.length();
    while (end > 0 && !Character.isWhitespace(text.charAt(end - 1))) {
      end--;
    }
    return text.subSequence(0, end).toString();
  }

  /** A person can authorize an external command only when the conversation can show its exact value. */
  boolean visibleInFull(String text) {
    return text != null && text.length() <= MAX_TEXT && text.equals(mask(text));
  }

  private String mask(String text) {
    return masker.text(text, new Taint(), MaskPolicy.SECRETS_ONLY).text();
  }

  private static void putText(ObjectNode node, String field, String value) {
    if (value != null) {
      node.put(field, value.length() > MAX_TEXT ? value.substring(0, MAX_TEXT) + "…" : value);
    }
  }
}
