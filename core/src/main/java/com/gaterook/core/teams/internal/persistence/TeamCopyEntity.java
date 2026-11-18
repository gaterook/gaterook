package com.gaterook.core.teams.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import org.hibernate.annotations.OptimisticLock;

/**
 * Table {@code team_copy}: the package of a copy this home received (docs/teams.md §8), sealed, with the statement the
 * source's device signed for it, and what this home made of it.
 */
@Entity
@Table(name = "team_copy")
public class TeamCopyEntity {

  @Id
  @Column(name = "grant_id", length = 40, nullable = false, updatable = false)
  private String grantId;

  @Column(name = "share_version", nullable = false)
  private long shareVersion;

  @Column(name = "hash", length = 43, nullable = false)
  private String hash;

  @Column(name = "size", nullable = false)
  private long size;

  @Column(name = "body", nullable = false)
  private byte[] body;

  @Column(name = "statement_jws", length = 16384, nullable = false)
  private String statementJws;

  @Column(name = "received_at", nullable = false)
  private Instant receivedAt;

  @Column(name = "applied_version")
  private Long appliedVersion;

  @Column(name = "endpoint_id", length = 36)
  private String endpointId;

  @Column(name = "connections", length = 8192)
  private String connections;

  @Column(name = "suspended", nullable = false)
  private boolean suspended;

  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected TeamCopyEntity() {}

  public TeamCopyEntity(String grantId) {
    this.grantId = grantId;
  }

  public String grantId() { return grantId; }
  public long shareVersion() { return shareVersion; }
  public String hash() { return hash; }
  public long size() { return size; }
  public byte[] body() { return body; }
  public String statementJws() { return statementJws; }
  public Instant receivedAt() { return receivedAt; }
  public Long appliedVersion() { return appliedVersion; }
  public String endpointId() { return endpointId; }
  /** The ids of the connections the copy made, as a JSON array, or {@code null} before it is added. */
  public String connections() { return connections; }
  /** Whether the copy's lease ran out: its connections serve no call until a new lease comes. */
  public boolean suspended() { return suspended; }
  public byte[] mac() { return mac; }
  public long version() { return version; }

  public void mac(byte[] mac) { this.mac = mac; }

  /** A package of {@code shareVersion}: its sealed bytes, their hash and size, and the statement that names them. */
  public void received(long shareVersion, String hash, long size, byte[] sealed, String statementJws, Instant at) {
    this.shareVersion = shareVersion;
    this.hash = hash;
    this.size = size;
    this.body = sealed;
    this.statementJws = statementJws;
    this.receivedAt = at;
  }

  public void applied(long version, String endpointId) {
    this.appliedVersion = version;
    this.endpointId = endpointId;
  }

  public void connections(String ids) { this.connections = ids; }

  public void suspended(boolean suspended) {
    this.suspended = suspended;
  }
}
