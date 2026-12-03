package com.gaterook.core.development.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

/** One signed conversation checkpoint for a run's current agent and account. */
@Entity
@Table(name = "development_run_memory")
public class DevelopmentRunMemory {
  @Id @Column(name = "run_id", length = 40)
  private String runId;
  @Column(name = "generation", nullable = false)
  private long generation;
  @Column(name = "start_seq", nullable = false)
  private long start;
  @Column(name = "covered_seq", nullable = false)
  private long covered;
  @Column(name = "summary", columnDefinition = "TEXT", nullable = false)
  private String summary;
  @Column(name = "mac", nullable = false)
  private byte[] mac;

  protected DevelopmentRunMemory() {}

  public DevelopmentRunMemory(String runId, long generation, long start, long covered, String summary, byte[] mac) {
    this.runId = runId;
    this.generation = generation;
    this.start = start;
    this.covered = covered;
    this.summary = summary;
    this.mac = mac;
  }

  public long getGeneration() { return generation; }
  public long getStart() { return start; }
  public long getCovered() { return covered; }
  public String getSummary() { return summary; }
  public byte[] getMac() { return mac; }
}
