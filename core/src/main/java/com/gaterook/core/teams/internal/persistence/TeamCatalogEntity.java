package com.gaterook.core.teams.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import org.hibernate.annotations.OptimisticLock;

/** Table {@code team_catalog}: the remote catalog of a grant this home received, as the host's device signed it. */
@Entity
@Table(name = "team_catalog")
public class TeamCatalogEntity {

  @Id
  @Column(name = "grant_id", length = 40, nullable = false, updatable = false)
  private String grantId;

  @Column(name = "share_version", nullable = false)
  private long shareVersion;

  @Column(name = "hash", length = 43, nullable = false)
  private String hash;

  @Column(name = "body", nullable = false)
  private byte[] body;

  @Column(name = "statement_jws", length = 16384, nullable = false)
  private String statementJws;

  @Column(name = "statement_iat", nullable = false)
  private Instant statementIat;

  @Column(name = "fetched_at", nullable = false)
  private Instant fetchedAt;

  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected TeamCatalogEntity() {}

  public TeamCatalogEntity(String grantId) {
    this.grantId = grantId;
  }

  public String grantId() { return grantId; }
  public long shareVersion() { return shareVersion; }
  public String hash() { return hash; }
  public byte[] body() { return body; }
  public String statementJws() { return statementJws; }
  public Instant statementIat() { return statementIat; }
  public Instant fetchedAt() { return fetchedAt; }
  public byte[] mac() { return mac; }
  public long version() { return version; }

  public void mac(byte[] mac) { this.mac = mac; }

  public void replace(long shareVersion, String hash, byte[] body, String statementJws, Instant statementIat,
      Instant fetchedAt) {
    this.shareVersion = shareVersion;
    this.hash = hash;
    this.body = body;
    this.statementJws = statementJws;
    this.statementIat = statementIat;
    this.fetchedAt = fetchedAt;
  }

  /** The same catalog was fetched again. */
  public void seen(Instant fetchedAt) {
    this.fetchedAt = fetchedAt;
  }
}
