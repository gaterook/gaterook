package com.gaterook.core.development.internal.run;

import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunPipelineEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunPipelineRepository;
import com.gaterook.core.development.internal.session.AgentSession;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.RowMac;
import java.util.List;
import java.util.Set;
import java.util.function.UnaryOperator;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;

/**
 * A run's place in its stages, signed like the run's row: the stages the person turned off, the stage it is on, its
 * risk class, its round of checks and what it waits for decide what the run may do next, so a row changed outside
 * GateRook is reported and never acted on. A run started before stages has no row and goes on without them.
 */
public final class PipelineRows {

  static final String TABLE = "development_run_pipeline";

  /**
   * A run's stages as signed. {@code round} is the round of checks the work is in, from 1; {@code limit} the last round
   * allowed before a run with findings stops for the person ({@link PipelineRules#ROUNDS} at first). {@code workMode}
   * is the mode the person chose for the work, kept while the run plans in Plan only ({@link PipelineRules#planning});
   * {@code null} once the work started in it.
   */
  public record Pipeline(String runId, Set<Stage> off, Stage stage, String risk, int round, int limit,
      String waiting, String workMode, String workProfile, long revision) {
    public Pipeline(String runId, Set<Stage> off, Stage stage, String risk, int round, int limit, String waiting,
        String workMode) {
      this(runId, off, stage, risk, round, limit, waiting, workMode, null, 0);
    }

    public Pipeline withProfile(String next, Set<Stage> nextOff) {
      return new Pipeline(runId, nextOff, stage, risk, round, limit, waiting, workMode, next, revision);
    }

    public Pipeline withOff(Set<Stage> next) {
      return new Pipeline(runId, next, stage, risk, round, limit, waiting, workMode, workProfile, revision);
    }

    public Pipeline at(Stage next, String nextWaiting) {
      return new Pipeline(runId, off, next, risk, round, limit, nextWaiting, workMode, workProfile, revision);
    }

    public Pipeline withRisk(String nextRisk) {
      return new Pipeline(runId, off, stage, nextRisk, round, limit, waiting, workMode, workProfile, revision);
    }

    public Pipeline withWorkMode(String next) {
      return new Pipeline(runId, off, stage, risk, round, limit, waiting, next, workProfile, revision);
    }

    /** The next round of checks, with at least that round allowed. */
    public Pipeline nextRound() {
      return new Pipeline(runId, off, stage, risk, round + 1, Math.max(limit, round + 1), waiting, workMode, workProfile, revision);
    }

    public Pipeline withLimit(int next) {
      return new Pipeline(runId, off, stage, risk, round, next, waiting, workMode, workProfile, revision);
    }
  }

  /** A run's stages as read: no pipeline for a run started before stages; not verified for a row changed outside. */
  public record Found(boolean verified, Pipeline pipeline) {}

  private final DevelopmentRunPipelineRepository pipelines;
  private final RowMac mac;
  private final IntegrityAlerts alerts;
  private final TransactionTemplate tx;
  private final TransactionTemplate readTx;

  public PipelineRows(DevelopmentRunPipelineRepository pipelines, RowMac mac, IntegrityAlerts alerts,
      PlatformTransactionManager transactions) {
    this.pipelines = pipelines;
    this.mac = mac;
    this.alerts = alerts;
    this.tx = new TransactionTemplate(transactions);
    this.readTx = new TransactionTemplate(transactions);
    this.readTx.setReadOnly(true);
  }

  /**
   * A new run's stages, on the first stage of its main line that is on; joins the caller's transaction. A run that
   * starts by planning keeps {@code workMode}, the mode the person chose, for the work.
   */
  public Pipeline create(String runId, Set<Stage> off, String workMode, String profile, boolean sensitive) {
    DevelopmentRunPipelineEntity row = new DevelopmentRunPipelineEntity(runId, PipelineRules.encode(off),
        PipelineRules.first(off).id(), PipelineRules.ROUNDS);
    row.setWorkProfile(profile);
    if (profile != null && sensitive) row.setRisk("high");
    row.setPolicyVersion(profile == null ? null : WorkProfiles.VERSION);
    row.setWorkMode(PipelineRules.planning(PipelineRules.first(off)) ? workMode : null);
    return tx.execute(s -> pipeline(saveSigned(row)));
  }

  /** The run's stages; a row that doesn't verify is reported. */
  public Found find(DevelopmentRunEntity run) {
    DevelopmentRunPipelineEntity row = readTx.execute(s -> pipelines.findById(run.getId()).orElse(null));
    if (row == null) {
      if (Boolean.TRUE.equals(run.getProfilePolicy())) {
        alerts.report("development-run", run.getId(), run.getIssueKey(), "missing work profile");
        return new Found(false, null);
      }
      return new Found(true, null);
    }
    if (!verified(run, row)) {
      return new Found(false, null);
    }
    return new Found(true, pipeline(row));
  }

  /**
   * The ids of the runs on one of {@code stages}, as the rows say before anything verified them: the caller reads
   * each run's stages with {@link #find} before it acts on one.
   */
  public List<String> runsOn(Set<Stage> stages) {
    List<String> ids = stages.stream().map(Stage::id).toList();
    return readTx.execute(s -> pipelines.findByStageIn(ids).stream()
        .map(DevelopmentRunPipelineEntity::getRunId).toList());
  }

  /** The ids of the runs on {@code stage} that wait for one of {@code waits}, unverified, as {@link #runsOn}. */
  public List<String> runsWaiting(Stage stage, Set<String> waits) {
    return readTx.execute(s -> pipelines.findByStageAndWaitingIn(stage.id(), waits).stream()
        .map(DevelopmentRunPipelineEntity::getRunId).toList());
  }

  /** Changes the run's stages, which must verify, and signs them again; 409 for a run without stages. */
  public Pipeline update(DevelopmentRunEntity run, UnaryOperator<Pipeline> change) {
    return tx.execute(s -> {
      DevelopmentRunPipelineEntity row = pipelines.findById(run.getId()).orElseThrow(() -> ProblemException.conflict(
          "No stages", "This run started before GateRook kept stages, so it has none to change."));
      if (!verified(run, row)) {
        throw RunRows.changedOutside();
      }
      Pipeline next = change.apply(pipeline(row));
      row.setStagesOff(PipelineRules.encode(next.off()));
      row.setStage(next.stage().id());
      row.setRisk(next.risk());
      row.setRound(next.round());
      row.setRoundLimit(next.limit());
      row.setWaiting(next.waiting());
      row.setWorkMode(next.workMode());
      row.setWorkProfile(next.workProfile());
      row.setPolicyVersion(next.workProfile() == null ? null : WorkProfiles.VERSION);
      return pipeline(saveSigned(row));
    });
  }

  private boolean verified(DevelopmentRunEntity run, DevelopmentRunPipelineEntity row) {
    boolean ok = mac.verify(TABLE, row.getRunId(), row.getVersion(), fields(row), row.getMac()) && readable(row)
        && (row.getWorkProfile() != null) == Boolean.TRUE.equals(run.getProfilePolicy());
    if (!ok) {
      alerts.report("development-run", run.getId(), run.getIssueKey() + " (" + run.getAgent() + ")",
          "development run stages");
    }
    return ok;
  }

  /** A signed row holds only what the core wrote; anything else is treated as changed outside. */
  private static boolean readable(DevelopmentRunPipelineEntity row) {
    try {
      PipelineRules.decode(row.getStagesOff());
      if (row.getWorkProfile() == null ? row.getPolicyVersion() != null
          : !Set.of("quick", "standard", "tdd").contains(row.getWorkProfile())
              || !Integer.valueOf(WorkProfiles.VERSION).equals(row.getPolicyVersion())) return false;
      return Stage.of(row.getStage()).isPresent() && row.getRound() >= 1 && row.getRoundLimit() >= 1
          && (row.getWorkMode() == null || AgentSession.Mode.of(row.getWorkMode()) != null);
    } catch (IllegalArgumentException e) {
      return false;
    }
  }

  private static Pipeline pipeline(DevelopmentRunPipelineEntity row) {
    return new Pipeline(row.getRunId(), PipelineRules.decode(row.getStagesOff()), Stage.of(row.getStage())
        .orElseThrow(), row.getRisk(), row.getRound(), row.getRoundLimit(), row.getWaiting(), row.getWorkMode(), row.getWorkProfile(), row.getVersion());
  }

  private DevelopmentRunPipelineEntity saveSigned(DevelopmentRunPipelineEntity row) {
    DevelopmentRunPipelineEntity saved = pipelines.saveAndFlush(row);
    saved.setMac(mac.sign(TABLE, saved.getRunId(), saved.getVersion(), fields(saved)));
    return pipelines.saveAndFlush(saved);
  }

  private JsonNode fields(DevelopmentRunPipelineEntity row) {
    var fields = mac.fields().put("stagesOff", row.getStagesOff()).put("stage", row.getStage()).put("risk", row.getRisk())
        .put("round", row.getRound()).put("limit", row.getRoundLimit()).put("waiting", row.getWaiting())
        .put("workMode", row.getWorkMode());
    if (row.getWorkProfile() != null || row.getPolicyVersion() != null) {
      fields.put("workProfile", row.getWorkProfile()).put("policyVersion", row.getPolicyVersion());
    }
    return fields;
  }
}
