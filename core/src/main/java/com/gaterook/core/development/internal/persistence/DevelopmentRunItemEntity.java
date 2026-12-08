package com.gaterook.core.development.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.IdClass;
import jakarta.persistence.Lob;
import jakarta.persistence.Table;
import java.io.Serializable;
import java.time.Instant;
import java.util.Objects;

/**
 * One item of a run's conversation: a message of the person, the agent's text or reasoning, a tool call, a plan, a
 * permission request or a question, usage, a notice. Its text is masked before it is stored. An item that changes
 * (text streaming in, a tool call finishing, a request decided) is updated in place and gets the run's next
 * {@code seq}; {@code position} keeps its place in the conversation.
 */
@Entity
@Table(name = "development_run_item")
@IdClass(DevelopmentRunItemEntity.Key.class)
public class DevelopmentRunItemEntity {

  public record Key(String runId, String itemId) implements Serializable {}

  @Id
  @Column(name = "run_id", length = 40, nullable = false, updatable = false)
  private String runId;

  @Id
  @Column(name = "item_id", length = 160, nullable = false, updatable = false)
  private String itemId;

  @Column(name = "seq", nullable = false)
  private long seq;

  @Column(name = "position", nullable = false, updatable = false)
  private long position;

  @Column(name = "kind", length = 16, nullable = false, updatable = false)
  private String kind;

  /** JSON of the item, its text masked. */
  @Lob
  @Column(name = "payload", nullable = false)
  private String payload;

  @Column(name = "context_generation")
  private Long contextGeneration;
  @Column(name = "context_mac")
  private byte[] contextMac;

  /** Whether the item is complete: text closed, a call finished, a request decided. */
  @Column(name = "final", nullable = false)
  private boolean done;

  @Column(name = "at", nullable = false)
  private Instant at;

  protected DevelopmentRunItemEntity() {}

  public DevelopmentRunItemEntity(String runId, String itemId, long seq, String kind, String payload, boolean done,
      Instant at) {
    this.runId = Objects.requireNonNull(runId, "runId");
    this.itemId = Objects.requireNonNull(itemId, "itemId");
    this.seq = seq;
    this.position = seq;
    this.kind = Objects.requireNonNull(kind, "kind");
    this.payload = Objects.requireNonNull(payload, "payload");
    this.done = done;
    this.at = Objects.requireNonNull(at, "at");
  }

  public String getRunId() {
    return runId;
  }

  public String getItemId() {
    return itemId;
  }

  public long getSeq() {
    return seq;
  }

  public long getPosition() {
    return position;
  }

  public String getKind() {
    return kind;
  }

  public String getPayload() {
    return payload;
  }

  public Long getContextGeneration() { return contextGeneration; }
  public byte[] getContextMac() { return contextMac; }

  public void signWorker(byte[] signature) {
    this.contextMac = signature;
  }

  public void signContext(long generation, byte[] mac) {
    contextGeneration = generation;
    contextMac = mac;
  }

  public boolean isDone() {
    return done;
  }

  public Instant getAt() {
    return at;
  }

  /** A new state of the item: it moves to {@code seq}, keeping its position. */
  public void update(long seq, String payload, boolean done, Instant at) {
    contextGeneration = null;
    contextMac = null;
    this.seq = seq;
    this.payload = Objects.requireNonNull(payload, "payload");
    this.done = done;
    this.at = Objects.requireNonNull(at, "at");
  }
}
