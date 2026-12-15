package com.gaterook.core.development.internal.run;

import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemRepository;
import com.gaterook.core.development.internal.persistence.DevelopmentRunMemory;
import com.gaterook.core.development.internal.persistence.DevelopmentRunMemoryRepository;
import com.gaterook.core.development.internal.persistence.DevelopmentRunRepository;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.RowMac;
import java.time.Clock;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.function.BiConsumer;
import java.util.function.Consumer;
import java.util.function.Predicate;
import org.springframework.data.domain.PageRequest;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * Run rows with their MAC: what decides where a run works and what it may do (issue, folder, worktree, branches, base
 * commit, agent and account, mode, endpoints, tokens, state) is signed, so an edit of the database outside GateRook
 * can't point a run, its hand-off or its removal somewhere else. A row that doesn't verify is reported and never
 * signed again.
 */
public final class RunRows {

  static final String TABLE = "development_run";
  /** Items in one page of {@link #items}. */
  public static final int PAGE = 500;
  private static final JsonMapper JSON = JsonMapper.builder().build();

  private final DevelopmentRunRepository runs;
  private final DevelopmentRunItemRepository items;
  private final DevelopmentRunMemoryRepository memories;
  private final RowMac mac;
  private final IntegrityAlerts alerts;
  private final Clock clock;
  private final TransactionTemplate tx;
  private final TransactionTemplate readTx;

  public RunRows(DevelopmentRunRepository runs, DevelopmentRunItemRepository items, DevelopmentRunMemoryRepository memories,
      RowMac mac,
      IntegrityAlerts alerts, PlatformTransactionManager transactions, Clock clock) {
    this.runs = runs;
    this.items = items;
    this.memories = memories;
    this.mac = mac;
    this.alerts = alerts;
    this.clock = clock;
    this.tx = new TransactionTemplate(transactions);
    this.readTx = new TransactionTemplate(transactions);
    this.readTx.setReadOnly(true);
  }

  public DevelopmentRunEntity insert(DevelopmentRunEntity row) {
    return tx.execute(s -> saveSigned(row));
  }

  /** The row; 404 when there is none. */
  public DevelopmentRunEntity get(String id) {
    return readTx.execute(s -> row(id));
  }

  public List<DevelopmentRunEntity> all() {
    return readTx.execute(s -> runs.findAllByOrderByCreatedAtDescIdAsc());
  }

  public List<String> recentModels(String accountId) {
    return readTx.execute(s -> runs.recentModelRuns(accountId).stream().filter(this::verified)
        .map(row -> row.getModel() == null ? "" : row.getModel()).toList());
  }

  public List<DevelopmentRunEntity> inStates(List<String> states) {
    return readTx.execute(s -> runs.findByStateInOrderByCreatedAtDescIdAsc(states));
  }

  public long maxSeq(String id) {
    return readTx.execute(s -> items.maxSeq(id));
  }

  public long replySeq(String id) {
    return readTx.execute(s -> items.replySeq(id));
  }

  /** The current agent's latest item of this kind. Earlier agents' plans stay in the transcript. */
  public Optional<DevelopmentRunItemEntity> lastItem(String id, String kind) {
    return readTx.execute(s -> items.findFirstByRunIdAndKindInOrderByPositionDesc(id, List.of(kind, "agent-switch"))
        .filter(item -> kind.equals(item.getKind())));
  }

  /** The first {@link #PAGE} item changes after {@code after}, in the order they were written. */
  public List<DevelopmentRunItemEntity> items(String id, long after) {
    return readTx.execute(s -> items.findTop500ByRunIdAndSeqGreaterThanOrderBySeqAsc(id, after));
  }

  /** Worker records belong to the coordinator's account generation. They never enter transferable chat memory. */
  public List<ObjectNode> workers(String id, long generation) {
    return readTx.execute(s -> items.findByRunIdAndKindOrderByPositionAsc(id, "turbo_worker").stream()
        .map(this::worker).filter(job -> job.path("generation").asLong(-1) == generation).toList());
  }

  public Optional<ObjectNode> worker(String id, long generation, String jobId) {
    return readTx.execute(s -> items.findById(new DevelopmentRunItemEntity.Key(id, "turbo@" + jobId))
        .map(this::worker).filter(job -> job.path("generation").asLong(-1) == generation));
  }

  private ObjectNode worker(DevelopmentRunItemEntity item) {
    if (!"turbo_worker".equals(item.getKind()) || !mac.verify("development_turbo_worker", item.getRunId(),
        item.getSeq(), mac.fields().put("item", item.getItemId()).put("payload", item.getPayload()),
        item.getContextMac())) throw changedOutside();
    return (ObjectNode) JSON.readTree(item.getPayload());
  }

  /** Persist the complete dispatch before launching any session. Later transitions compare their prior revision. */
  public long writeWorkers(String id, long generation, List<ObjectNode> jobs) {
    return tx.execute(s -> {
      DevelopmentRunEntity owner = row(id);
      if (!verified(owner) || owner.getTurboConcurrency() == null || owner.getAgentGeneration() != generation)
        throw changedOutside();
      long seq = items.maxSeq(id);
      for (ObjectNode job : jobs) {
        String key = "turbo@" + job.get("jobId").asString();
        var prior = items.findById(new DevelopmentRunItemEntity.Key(id, key)).orElse(null);
        long revision = job.get("revision").asLong();
        if ((prior == null ? 0 : worker(prior).path("revision").asLong()) + 1 != revision
            || generation != job.get("generation").asLong()) throw changedOutside();
        String payload = JSON.writeValueAsString(job);
        boolean done = job.get("done").asBoolean();
        Instant now = clock.instant();
        seq++;
        if (prior == null) prior = new DevelopmentRunItemEntity(id, key, seq, "turbo_worker", payload, done, now);
        else prior.update(seq, payload, done, now);
        signWorker(prior);
        items.save(prior);
      }
      return seq;
    });
  }

  public void verifyWorker(DevelopmentRunItemEntity item) { worker(item); }

  private void signWorker(DevelopmentRunItemEntity item) {
    item.signWorker(mac.sign("development_turbo_worker", item.getRunId(), item.getSeq(),
        mac.fields().put("item", item.getItemId()).put("payload", item.getPayload())));
  }

  /** Only a signed selection from the original start form can name skills in the switch preview. */
  public List<String> initialSkills(String id) {
    return readTx.execute(s -> items.findFirstByRunIdAndKindOrderByPositionAsc(id, "user")
        .filter(i -> Long.valueOf(0).equals(i.getContextGeneration()))
        .map(i -> {
          if (!verifiedContextItem(i)) throw changedOutside();
          return JSON.readTree(i.getPayload()).path("selectedSkills").valueStream().map(JsonNode::asString).toList();
        }).orElseGet(List::of));
  }

  /** Read the eligible dialogue in conversation order from one consistent snapshot, a bounded page at a time. */
  public void readHistory(String id, long generation, List<String> kinds, Memory memory,
      BiConsumer<String, String> accept) {
    readTx.executeWithoutResult(tx -> {
      long position = memory.start();
      var limit = PageRequest.of(0, 64);
      while (true) {
        var page = items.reviewHistory(id, kinds, generation, position, memory.covered(), limit);
        if (page.isEmpty()) return;
        page.forEach(i -> accept.accept(i.getKind(), i.getPayload()));
        position = page.getLast().getPosition();
      }
    });
  }

  /**
   * The dialogue GateRook signed for this agent generation that the saved summary doesn't cover yet, in conversation
   * order: what may go to that agent without the person's review. 409 for an item whose signature doesn't hold.
   */
  public void readSignedHistory(String id, long generation, List<String> kinds, Memory memory,
      BiConsumer<String, String> accept) {
    readTx.executeWithoutResult(tx -> {
      long position = memory.start();
      var limit = PageRequest.of(0, 64);
      while (true) {
        var page = items.signedHistory(id, kinds, generation, position, memory.covered(), limit);
        if (page.isEmpty()) return;
        for (var i : page) {
          if (!verifiedContextItem(i)) throw changedOutside();
          if (eligibleSource(i.getKind(), i.isDone())) accept.accept(i.getKind(), i.getPayload());
          position = i.getPosition();
        }
      }
    });
  }

  /**
   * At most {@code limit} items of the dialogue GateRook signed for this agent generation, newest first, after the
   * point where the generation joined the run ({@code start}) and before {@code before}. 409 for an item whose
   * signature doesn't hold.
   */
  public List<DevelopmentRunItemEntity> signedDialogueBefore(String id, long generation, List<String> kinds,
      long start, long before, int limit) {
    return readTx.execute(tx -> {
      var page = items.signedBefore(id, kinds, generation, start, before, PageRequest.of(0, limit));
      for (var i : page) {
        if (!verifiedContextItem(i)) throw changedOutside();
      }
      return page;
    });
  }

  public record Memory(long start, long covered, String text) {}

  /** A missing checkpoint is expected on an original or legacy run. A new switch always writes one with its row. */
  public Memory memory(DevelopmentRunEntity owner) {
    var stored = memories.findById(owner.getId()).orElse(null);
    if (stored == null && owner.getSwitchPosition() == null) return new Memory(0, 0, "");
    if (stored == null || stored.getGeneration() != owner.getAgentGeneration()
        || (owner.getSwitchPosition() != null && stored.getStart() != owner.getSwitchPosition())
        || !mac.verify("development_run_memory", owner.getId(), stored.getCovered(),
            memoryFields(owner, stored.getStart(), stored.getSummary()), stored.getMac())) {
      throw changedOutside();
    }
    return new Memory(stored.getStart(), stored.getCovered(), stored.getSummary());
  }

  private JsonNode memoryFields(DevelopmentRunEntity owner, long start, String text) {
    return mac.fields().put("generation", owner.getAgentGeneration()).put("agent", owner.getAgent())
        .put("account", owner.getAccountId()).put("start", start).put("text", text);
  }

  private void writeMemory(DevelopmentRunEntity owner, long start, long covered, String text) {
    byte[] signature = mac.sign("development_run_memory", owner.getId(), covered, memoryFields(owner, start, text));
    memories.saveAndFlush(new DevelopmentRunMemory(owner.getId(), owner.getAgentGeneration(), start, covered,
        text, signature));
  }

  /** Recheck the recipient and source checkpoint in the same transaction that publishes the model's answer. */
  public boolean advanceMemory(String id, Predicate<DevelopmentRunEntity> current, long after, long through,
      String text) {
    return Boolean.TRUE.equals(tx.execute(s -> {
      DevelopmentRunEntity run = row(id);
      if (!verified(run)) throw changedOutside();
      if (!current.test(run)) return false;
      Memory before = memory(run);
      if (before.covered() != after || through <= after) return false;
      writeMemory(run, before.start(), through, text);
      return true;
    }));
  }

  /** Only content the core wrote for this recipient is eligible for unattended transfer to that provider. */
  public void signContextItem(DevelopmentRunItemEntity item, long generation) {
    if (!eligibleSource(item.getKind(), item.isDone())) return;
    JsonNode fields = itemFields(item.getItemId(), generation, item.getPosition(), item.getKind(), item.getPayload(),
        item.isDone());
    item.signContext(generation, mac.sign("development_run_item", item.getRunId(), item.getSeq(), fields));
  }

  public boolean verifiedContextItem(DevelopmentRunItemEntity item) {
    Long generation = item.getContextGeneration();
    return generation != null && item.getContextMac() != null
        && mac.verify("development_run_item", item.getRunId(), item.getSeq(),
            itemFields(item.getItemId(), generation, item.getPosition(), item.getKind(), item.getPayload(), item.isDone()),
            item.getContextMac());
  }

  private static boolean eligibleSource(String kind, boolean done) {
    return switch (kind) {
      case "text" -> done;
      case "user", "plan", "question" -> true;
      default -> false;
    };
  }

  private JsonNode itemFields(String id, long generation, long position, String kind, String payload, boolean done) {
    return mac.fields().put("item", id).put("generation", generation).put("position", position)
        .put("kind", kind).put("payload", payload).put("done", done);
  }

  public long contextBytes(String id, long generation, long after) {
    return items.contextBytes(id, generation, after);
  }

  /** Returns the last consumed change sequence. A new version of a prior dialogue item has a new sequence. */
  public long readSource(String id, long generation, Memory memory,
      Predicate<DevelopmentRunItemRepository.HistoryItem> accept) {
    return readTx.execute(tx -> {
      long cursor = memory.covered();
      while (true) {
        var page = items.findTop64ByRunIdAndContextGenerationAndContextMacIsNotNullAndSeqGreaterThanOrderBySeqAsc(
            id, generation, cursor);
        if (page.isEmpty()) return cursor;
        for (var item : page) {
          if (item.getPosition() <= memory.start() || !eligibleSource(item.getKind(), item.isDone())
              || !mac.verify("development_run_item", id, item.getSeq(), itemFields(item.getItemId(), generation,
                  item.getPosition(), item.getKind(), item.getPayload(), item.isDone()), item.getContextMac())) {
            throw changedOutside();
          }
          cursor = item.getSeq();
          if (!accept.test(item)) return cursor;
        }
      }
    });
  }

  /**
   * Recovers the last core's state and closes its outstanding requests. A signed idle row has no turn to interrupt.
   */
  public void recover(String id, String interruptionWarning) {
    tx.executeWithoutResult(s -> {
      DevelopmentRunEntity row = row(id);
      if (!verified(row)) {
        return;
      }
      Instant now = clock.instant();
      long seq = items.maxSeq(id);
      for (DevelopmentRunItemEntity i : items.findByRunIdAndKindInAndDoneFalse(id, List.of("permission",
          "question"))) {
        long generation = row.getAgentGeneration();
        boolean trusted = i.getContextGeneration() != null && i.getContextGeneration() == generation
            && eligibleSource(i.getKind(), i.isDone()) && mac.verify("development_run_item", id, i.getSeq(),
                itemFields(i.getItemId(), generation, i.getPosition(), i.getKind(), i.getPayload(), i.isDone()),
                i.getContextMac());
        ObjectNode payload;
        try {
          payload = JSON.readTree(i.getPayload()) instanceof ObjectNode o ? o : JSON.createObjectNode();
        } catch (JacksonException e) {
          payload = JSON.createObjectNode();
        }
        payload.put("state", "ended").put("reason", "GateRook stopped while this waited.").put("done", true);
        i.update(++seq, JSON.writeValueAsString(payload), true, now);
        if (trusted) signContextItem(i, generation);
      }
      if (row.getTurboConcurrency() != null) {
        for (var item : items.findByRunIdAndKindInAndDoneFalse(id, List.of("turbo_worker"))) {
          ObjectNode job = worker(item);
          job.put("done", true).put("status", "cancelled").put("needsRecovery", true)
              .put("result", "GateRook stopped while this worker was pending. The coordinator can review its checkout.")
              .put("revision", job.get("revision").asLong() + 1);
          item.update(++seq, JSON.writeValueAsString(job), true, now);
          signWorker(item);
        }
      }
      boolean idle = ActiveRun.IDLE.equals(row.getState());
      if (!idle) {
        ObjectNode notice = JSON.createObjectNode().put("type", "notice").put("level", "warning")
            .put("text", interruptionWarning).put("done", true);
        items.save(new DevelopmentRunItemEntity(id, "notice-restart-" + now.toEpochMilli(), ++seq, "notice",
            JSON.writeValueAsString(notice), true, now));
      }
      row.setState(idle ? ActiveRun.READY : ActiveRun.INTERRUPTED);
      row.setWaiting(null);
      row.setEndedAt(idle ? row.getUpdatedAt() : now);
      row.setLastSeq(seq);
      row.setUpdatedAt(now);
      saveSigned(row);
    });
  }

  /** Changes a verified row and signs it again; 409 when it doesn't verify. */
  public DevelopmentRunEntity update(String id, Consumer<DevelopmentRunEntity> change) {
    return tx.execute(s -> {
      DevelopmentRunEntity row = row(id);
      if (!verified(row)) {
        throw changedOutside();
      }
      change.accept(row);
      row.setUpdatedAt(clock.instant());
      return saveSigned(row);
    });
  }

  /** Records the selected agent and its place in the chat together with the new run credentials. */
  public DevelopmentRunEntity restart(String id, String tokenIds, String agent, String accountId, String switchContext) {
    return update(id, row -> {
      long seq = items.maxSeq(id);
      if (agent != null) {
        ObjectNode change = JSON.createObjectNode().put("type", "agent-switch").put("fromAgent", row.getAgent())
            .put("fromAccountId", row.getAccountId()).put("agent", agent).put("accountId", accountId)
            .put("done", true);
        seq++;
        row.switchAgent(agent, accountId, switchContext, seq);
        writeMemory(row, seq, seq, switchContext == null ? "" : switchContext);
        items.save(new DevelopmentRunItemEntity(id, "switch@" + row.getAgentGeneration(), seq, "agent-switch",
            JSON.writeValueAsString(change), true, clock.instant()));
      }
      row.setLastSeq(seq);
      row.setTokenIds(tokenIds);
      row.setState(ActiveRun.STARTING);
      row.setWaiting(null);
      row.setError(null);
      row.setEndedAt(null);
    });
  }

  /** Whether the row's MAC holds; a row that fails is reported once per check. */
  public boolean verified(DevelopmentRunEntity row) {
    boolean ok = mac.verify(TABLE, row.getId(), row.getVersion(), fields(row), row.getMac());
    if (!ok) {
      alerts.report("development-run", row.getId(), row.getIssueKey() + " (" + row.getAgent() + ")",
          "development run row");
    }
    return ok;
  }

  public static ProblemException changedOutside() {
    return ProblemException.conflict("Changed outside GateRook", "This run was changed outside GateRook, so GateRook "
        + "doesn't act on it. Its worktree stays where it is.");
  }

  private DevelopmentRunEntity row(String id) {
    return runs.findById(id == null ? "" : id).orElseThrow(() -> ProblemException.notFound("Run not found",
        "There is no such run."));
  }

  private DevelopmentRunEntity saveSigned(DevelopmentRunEntity row) {
    DevelopmentRunEntity saved = runs.saveAndFlush(row);
    saved.setMac(mac.sign(TABLE, saved.getId(), saved.getVersion(), fields(saved)));
    return runs.saveAndFlush(saved);
  }

  private JsonNode fields(DevelopmentRunEntity r) {
    ObjectNode f = mac.fields();
    if (r.getTurboConcurrency() != null) f.put("turboConcurrency", r.getTurboConcurrency());
    if (r.getProfilePolicy() != null) f.put("profilePolicy", r.getProfilePolicy());
    f.put("connectionId", r.getConnectionId());
    f.put("trackerKind", r.getTrackerKind());
    f.put("issueKey", r.getIssueKey());
    f.put("issueUrl", r.getIssueUrl());
    f.put("scopeKey", r.getScopeKey());
    f.put("folder", r.getFolder());
    f.put("agent", r.getAgent());
    f.put("accountId", r.getAccountId());
    f.put("state", r.getState());
    // A paused pull-request watch records the inactive state to restore. Older stopped rows have no wait.
    if (ActiveRun.STOPPED.equals(r.getState()) && r.getWaiting() != null) {
      f.put("stoppedWaiting", r.getWaiting());
    }
    f.put("mode", r.getMode());
    f.put("model", r.getModel());
    f.put("effort", r.getEffort());
    if (r.getUltraMode() != null) f.put("ultraMode", r.getUltraMode());
    if (r.getFastMode() != null) f.put("fastMode", r.getFastMode());
    f.put("branch", r.getBranch());
    f.put("baseBranch", r.getBaseBranch());
    f.put("baseSha", r.getBaseSha());
    f.put("worktree", r.getWorktree());
    if (r.getRepositories() != null) {
      f.put("repositories", r.getRepositories());
    }
    f.put("sessionId", r.getSessionId());
    // Preserve the MAC representation of rows created before agent switching.
    if (r.getAgentGeneration() != 0 || r.needsContext()) {
      f.put("agentGeneration", r.getAgentGeneration());
      f.put("needsContext", r.needsContext());
    }
    if (r.getSwitchContext() != null) {
      f.put("switchContext", r.getSwitchContext());
    }
    if (r.getSwitchPosition() != null) {
      f.put("switchPosition", r.getSwitchPosition());
    }
    f.put("endpoints", r.getEndpoints());
    f.put("tokenIds", r.getTokenIds());
    f.put("prUrl", r.getPrUrl());
    f.put("handoff", r.getHandoff());
    f.put("createdAt", r.getCreatedAt().toEpochMilli());
    f.put("endedAt", r.getEndedAt() == null ? null : r.getEndedAt().toEpochMilli());
    return f;
  }
}
