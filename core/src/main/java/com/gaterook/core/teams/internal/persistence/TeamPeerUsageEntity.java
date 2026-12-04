package com.gaterook.core.teams.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.IdClass;
import jakarta.persistence.Table;
import java.io.Serializable;

/** A recipient's usage at one millisecond, charged by an atomic conditional upsert in PeerBudgets. */
@Entity
@Table(name = "team_peer_usage")
@IdClass(TeamPeerUsageEntity.Key.class)
public class TeamPeerUsageEntity {

  public record Key(String orgId, String accountKey, long bucketMs) implements Serializable {}

  @Id
  @Column(name = "org_id", nullable = false)
  private String orgId;

  @Id
  @Column(name = "account_key", nullable = false)
  private String accountKey;

  @Id
  @Column(name = "bucket_ms", columnDefinition = "integer", nullable = false)
  private long bucketMs;

  @Column(name = "calls", columnDefinition = "integer", nullable = false)
  private long calls;

  @Column(name = "bytes", columnDefinition = "integer", nullable = false)
  private long bytes;
}
