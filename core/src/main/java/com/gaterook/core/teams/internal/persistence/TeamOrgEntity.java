package com.gaterook.core.teams.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import org.hibernate.annotations.OptimisticLock;

/** Table {@code team_org}: an organization this home follows, at the head of its log it verified. */
@Entity
@Table(name = "team_org")
public class TeamOrgEntity {

  @Id
  @Column(name = "org_id", length = 40, nullable = false, updatable = false)
  private String orgId;

  @Column(name = "genesis", length = 43, nullable = false, updatable = false)
  private String genesis;

  @Column(name = "pinned_at", nullable = false, updatable = false)
  private Instant pinnedAt;

  @Column(name = "seq", nullable = false)
  private long seq;

  @Column(name = "head", length = 43, nullable = false)
  private String head;

  @Column(name = "state", length = 4194304, nullable = false)
  private String state;

  @Column(name = "checkpoint", length = 2048)
  private String checkpoint;

  @Column(name = "checkpoint_at")
  private Instant checkpointAt;

  @Column(name = "problem", length = 10)
  private String problem;

  @Column(name = "proof", length = 4194304)
  private String proof;

  @Column(name = "problem_at")
  private Instant problemAt;

  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected TeamOrgEntity() {}

  public TeamOrgEntity(String orgId, String genesis, Instant pinnedAt) {
    this.orgId = orgId;
    this.genesis = genesis;
    this.pinnedAt = pinnedAt;
    this.seq = -1;
    this.head = "";
    this.state = "{}";
  }

  public String orgId() { return orgId; }
  public String genesis() { return genesis; }
  public Instant pinnedAt() { return pinnedAt; }
  public long seq() { return seq; }
  public String head() { return head; }
  public String state() { return state; }
  public String checkpoint() { return checkpoint; }
  public Instant checkpointAt() { return checkpointAt; }
  public String problem() { return problem; }
  public String proof() { return proof; }
  public Instant problemAt() { return problemAt; }
  public byte[] mac() { return mac; }
  public long version() { return version; }

  public void mac(byte[] mac) { this.mac = mac; }

  /** The head this home verified now, with the state there. */
  public void head(long seq, String head, String state) {
    this.seq = seq;
    this.head = head;
    this.state = state;
  }

  /** A newer checkpoint of the head. */
  public void checkpoint(String checkpoint, Instant at) {
    this.checkpoint = checkpoint;
    this.checkpointAt = at;
  }

  /** What is wrong with the log, with what shows it; the first problem stays. */
  public void problem(String problem, String proof, Instant at) {
    if (this.problem == null) {
      this.problem = problem;
      this.proof = proof;
      this.problemAt = at;
    }
  }
}
