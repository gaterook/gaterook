package com.gaterook.core.teams.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import org.hibernate.annotations.OptimisticLock;

/** Table {@code team_org_entry}: one verified entry of an organization's log. */
@Entity
@Table(name = "team_org_entry")
public class TeamOrgEntryEntity {

  @Id
  @Column(name = "id", length = 64, nullable = false, updatable = false)
  private String id;

  @Column(name = "org_id", length = 40, nullable = false, updatable = false)
  private String orgId;

  @Column(name = "seq", nullable = false, updatable = false)
  private long seq;

  @Column(name = "hash", length = 43, nullable = false, updatable = false)
  private String hash;

  @Column(name = "entry", length = 1048576, nullable = false, updatable = false)
  private String entry;

  @Column(name = "seen_at", nullable = false, updatable = false)
  private Instant seenAt;

  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected TeamOrgEntryEntity() {}

  public TeamOrgEntryEntity(String orgId, long seq, String hash, String entry, Instant seenAt) {
    this.id = id(orgId, seq);
    this.orgId = orgId;
    this.seq = seq;
    this.hash = hash;
    this.entry = entry;
    this.seenAt = seenAt;
  }

  /** The row id of position {@code seq} of {@code orgId}. */
  public static String id(String orgId, long seq) {
    return orgId + ":" + seq;
  }

  public String id() { return id; }
  public String orgId() { return orgId; }
  public long seq() { return seq; }
  public String hash() { return hash; }
  public String entry() { return entry; }
  public Instant seenAt() { return seenAt; }
  public byte[] mac() { return mac; }
  public long version() { return version; }

  public void mac(byte[] mac) { this.mac = mac; }
}
