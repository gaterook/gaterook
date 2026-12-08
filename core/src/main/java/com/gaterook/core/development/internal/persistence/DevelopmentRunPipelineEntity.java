package com.gaterook.core.development.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.util.Objects;
import org.hibernate.annotations.OptimisticLock;

/**
 * A run's place in its nine stages: the stages the person turned off (their ids, comma-separated), the stage it is on,
 * the risk class its brief gave, the round of checks and what it waits for from the person. Under a row MAC, like the
 * run's own row.
 */
@Entity
@Table(name = "development_run_pipeline")
public class DevelopmentRunPipelineEntity {

  @Id
  @Column(name = "run_id", length = 40, nullable = false, updatable = false)
  private String runId;

  @Column(name = "stages_off", length = 200, nullable = false)
  private String stagesOff;

  @Column(name = "stage", length = 16, nullable = false)
  private String stage;

  @Column(name = "risk", length = 8)
  private String risk;

  @Column(name = "check_round", nullable = false)
  private int round;

  /** The last round of checks allowed before a run with findings stops for the person. */
  @Column(name = "round_limit", nullable = false)
  private int roundLimit;

  @Column(name = "waiting", length = 16)
  private String waiting;

  /** The mode the person chose for the work, kept while the run plans in Plan only; {@code null} after. */
  @Column(name = "work_mode", length = 16)
  private String workMode;

  @Column(name = "work_profile", length = 12)
  private String workProfile;

  @Column(name = "policy_version")
  private Integer policyVersion;

  public String getWorkProfile() { return workProfile; }
  public void setWorkProfile(String value) { this.workProfile = value; }
  public Integer getPolicyVersion() { return policyVersion; }
  public void setPolicyVersion(Integer value) { this.policyVersion = value; }

  /** HMAC of the row ({@code platform.RowMac}); written after the flush that settled {@code version}. */
  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected DevelopmentRunPipelineEntity() {}

  public DevelopmentRunPipelineEntity(String runId, String stagesOff, String stage, int roundLimit) {
    this.runId = Objects.requireNonNull(runId, "runId");
    this.stagesOff = Objects.requireNonNull(stagesOff, "stagesOff");
    this.stage = Objects.requireNonNull(stage, "stage");
    this.round = 1;
    this.roundLimit = roundLimit;
  }

  public String getRunId() { return runId; }
  public String getStagesOff() { return stagesOff; }
  public void setStagesOff(String stagesOff) { this.stagesOff = Objects.requireNonNull(stagesOff, "stagesOff"); }
  public String getStage() { return stage; }
  public void setStage(String stage) { this.stage = Objects.requireNonNull(stage, "stage"); }
  public String getRisk() { return risk; }
  public void setRisk(String risk) { this.risk = risk; }
  public int getRound() { return round; }
  public void setRound(int round) { this.round = round; }
  public int getRoundLimit() { return roundLimit; }
  public void setRoundLimit(int roundLimit) { this.roundLimit = roundLimit; }
  public String getWaiting() { return waiting; }
  public void setWaiting(String waiting) { this.waiting = waiting; }
  public String getWorkMode() { return workMode; }
  public void setWorkMode(String workMode) { this.workMode = workMode; }
  public byte[] getMac() { return mac; }
  public void setMac(byte[] mac) { this.mac = mac; }
  public long getVersion() { return version; }
}
