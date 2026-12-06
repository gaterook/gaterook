package com.gaterook.core.development.internal.run;

import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunStageEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunStageRepository;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.RowMac;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * What the stages of a run left, signed like the run's row: a review's verdict and a brief's risk class decide whether
 * the plan waits for the person, so a row changed outside GateRook is reported and never shown or acted on. Results
 * arrive masked ({@link StageReports}).
 */
public final class StageRows {

  static final String TABLE = "development_run_stage";

  /** One stage's result in one round: {@code state} is {@code working} or {@code done}. */
  public record Result(Stage stage, int round, String part, String state, JsonNode report, String sessionId,
      Instant startedAt, Instant endedAt) {}

  /** A run's results in the order they started; not verified when a row was changed outside GateRook. */
  public record Found(boolean verified, List<Result> results) {

    /** The latest result of {@code stage}'s part {@code part}, or {@code null}. */
    public Result latest(Stage stage, String part) {
      Result found = null;
      for (Result r : results) {
        if (r.stage() == stage && r.part().equals(part) && (found == null || r.round() >= found.round())) {
          found = r;
        }
      }
      return found;
    }
  }

  private final DevelopmentRunStageRepository stages;
  private final RowMac mac;
  private final IntegrityAlerts alerts;
  private final JsonMapper json;
  private final TransactionTemplate tx;
  private final TransactionTemplate readTx;

  public StageRows(DevelopmentRunStageRepository stages, RowMac mac, IntegrityAlerts alerts,
      PlatformTransactionManager transactions, JsonMapper json) {
    this.stages = stages;
    this.mac = mac;
    this.alerts = alerts;
    this.json = json;
    this.tx = new TransactionTemplate(transactions);
    this.readTx = new TransactionTemplate(transactions);
    this.readTx.setReadOnly(true);
  }

  /** Writes a stage's result for a round, new or in place, and signs it. */
  public Result put(String runId, Stage stage, int round, String part, String state, JsonNode report,
      String sessionId, Instant startedAt, Instant endedAt) {
    return tx.execute(s -> {
      DevelopmentRunStageEntity row = stages.findById(new DevelopmentRunStageEntity.Key(runId, stage.id(), round, part))
          .orElseGet(() -> new DevelopmentRunStageEntity(runId, stage.id(), round, part, state, startedAt));
      row.setState(state);
      row.setResult(report == null ? null : json.writeValueAsString(report));
      row.setSessionId(sessionId);
      row.setEndedAt(endedAt);
      DevelopmentRunStageEntity saved = stages.saveAndFlush(row);
      saved.setMac(mac.sign(TABLE, id(saved), saved.getVersion(), fields(saved)));
      return result(stages.saveAndFlush(saved));
    });
  }

  /** The run's results; a row that doesn't verify is reported, and none of them is then trusted. */
  public Found find(DevelopmentRunEntity run) {
    List<DevelopmentRunStageEntity> rows = readTx.execute(s -> stages.findByRunIdOrderByStartedAtAsc(run.getId()));
    List<Result> results = new ArrayList<>();
    for (DevelopmentRunStageEntity row : rows) {
      Result r = mac.verify(TABLE, id(row), row.getVersion(), fields(row), row.getMac()) ? result(row) : null;
      if (r == null) {
        alerts.report("development-run", run.getId(), run.getIssueKey() + " (" + run.getAgent() + ")",
            "development run stage results");
        return new Found(false, List.of());
      }
      results.add(r);
    }
    return new Found(true, List.copyOf(results));
  }

  /**
   * The latest result of {@code stage}'s part {@code part} of each of {@code runs}, read at once for a list. A run with
   * a row of that part that doesn't verify is reported and has none.
   */
  public Map<String, Result> latestOf(Collection<DevelopmentRunEntity> runs, Stage stage, String part) {
    Map<String, DevelopmentRunEntity> byId = new HashMap<>();
    runs.forEach(r -> byId.put(r.getId(), r));
    if (byId.isEmpty()) {
      return Map.of();
    }
    List<DevelopmentRunStageEntity> rows = readTx.execute(s -> stages.findByRunIdInAndStageAndPart(byId.keySet(),
        stage.id(), part));
    Map<String, Result> latest = new HashMap<>();
    Set<String> changed = new HashSet<>();
    for (DevelopmentRunStageEntity row : rows) {
      if (changed.contains(row.getRunId())) {
        continue;
      }
      Result r = mac.verify(TABLE, id(row), row.getVersion(), fields(row), row.getMac()) ? result(row) : null;
      if (r == null) {
        DevelopmentRunEntity run = byId.get(row.getRunId());
        alerts.report("development-run", run.getId(), run.getIssueKey() + " (" + run.getAgent() + ")",
            "development run stage results");
        changed.add(row.getRunId());
        latest.remove(row.getRunId());
        continue;
      }
      latest.merge(row.getRunId(), r, (a, b) -> b.round() >= a.round() ? b : a);
    }
    return latest;
  }

  /** The round a new result of {@code stage} takes: one after the latest. */
  public static int nextRound(Found found, Stage stage) {
    return found.results().stream().filter(r -> r.stage() == stage).mapToInt(Result::round).max().orElse(0) + 1;
  }

  /** A signed row holds only what the core wrote; anything else is treated as changed outside. */
  private Result result(DevelopmentRunStageEntity row) {
    Stage stage = Stage.of(row.getStage()).orElse(null);
    if (stage == null) {
      return null;
    }
    JsonNode report = null;
    if (row.getResult() != null) {
      try {
        report = json.readTree(row.getResult());
      } catch (JacksonException e) {
        return null;
      }
    }
    return new Result(stage, row.getRound(), row.getPart(), row.getState(), report, row.getSessionId(),
        row.getStartedAt(), row.getEndedAt());
  }

  private static String id(DevelopmentRunStageEntity row) {
    return row.getRunId() + "/" + row.getStage() + "/" + row.getRound() + "/" + row.getPart();
  }

  private JsonNode fields(DevelopmentRunStageEntity row) {
    // Times as epoch milliseconds, as the run's row signs them: the database keeps no finer precision.
    return mac.fields().put("state", row.getState()).put("result", row.getResult())
        .put("sessionId", row.getSessionId()).put("startedAt", row.getStartedAt().toEpochMilli())
        .put("endedAt", row.getEndedAt() == null ? null : row.getEndedAt().toEpochMilli());
  }
}
