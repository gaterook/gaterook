package com.gaterook.core.development.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.IdClass;
import jakarta.persistence.Lob;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.io.Serializable;
import java.time.Instant;
import java.util.Objects;
import org.hibernate.annotations.OptimisticLock;

/**
 * What one stage of a run left, once per round: the brief, a version of the plan, a review of it, and later the test
 * plan and each check of a round ({@code part}; {@code main} for a stage with one part). {@code result} is the
 * report as JSON, masked before it is stored; {@code sessionId} is the conversation of the separate session that did a
 * review or a check. Under a row MAC, like the run's own row.
 */
@Entity
@Table(name = "development_run_stage")
@IdClass(DevelopmentRunStageEntity.Key.class)
public class DevelopmentRunStageEntity {

  public record Key(String runId, String stage, int round, String part) implements Serializable {}

  @Id
  @Column(name = "run_id", length = 40, nullable = false, updatable = false)
  private String runId;

  @Id
  @Column(name = "stage", length = 16, nullable = false, updatable = false)
  private String stage;

  @Id
  @Column(name = "check_round", nullable = false, updatable = false)
  private int round;

  @Id
  @Column(name = "part", length = 16, nullable = false, updatable = false)
  private String part;

  @Column(name = "state", length = 16, nullable = false)
  private String state;

  /** The report as JSON, its texts masked; {@code null} until the stage reported. */
  @Lob
  @Column(name = "result")
  private String result;

  @Column(name = "session_id", length = 128)
  private String sessionId;

  @Column(name = "started_at", nullable = false)
  private Instant startedAt;

  @Column(name = "ended_at")
  private Instant endedAt;

  /** HMAC of the row ({@code platform.RowMac}); written after the flush that settled {@code version}. */
  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected DevelopmentRunStageEntity() {}

  public DevelopmentRunStageEntity(String runId, String stage, int round, String part, String state,
      Instant startedAt) {
    this.runId = Objects.requireNonNull(runId, "runId");
    this.stage = Objects.requireNonNull(stage, "stage");
    this.round = round;
    this.part = Objects.requireNonNull(part, "part");
    this.state = Objects.requireNonNull(state, "state");
    this.startedAt = Objects.requireNonNull(startedAt, "startedAt");
  }

  public String getRunId() { return runId; }
  public String getStage() { return stage; }
  public int getRound() { return round; }
  public String getPart() { return part; }
  public String getState() { return state; }
  public void setState(String state) { this.state = Objects.requireNonNull(state, "state"); }
  public String getResult() { return result; }
  public void setResult(String result) { this.result = result; }
  public String getSessionId() { return sessionId; }
  public void setSessionId(String sessionId) { this.sessionId = sessionId; }
  public Instant getStartedAt() { return startedAt; }
  public Instant getEndedAt() { return endedAt; }
  public void setEndedAt(Instant endedAt) { this.endedAt = endedAt; }
  public byte[] getMac() { return mac; }
  public void setMac(byte[] mac) { this.mac = mac; }
  public long getVersion() { return version; }
}
