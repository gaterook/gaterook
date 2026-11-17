package com.gaterook.core.teams.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import org.hibernate.annotations.OptimisticLock;

/** Table {@code team_proxy}: a proxy role this home accepted for an organization. */
@Entity
@Table(name = "team_proxy")
public class TeamProxyEntity {

  @Id
  @Column(name = "org_id", length = 40, nullable = false, updatable = false)
  private String orgId;

  @Column(name = "roles", length = 40, nullable = false)
  private String roles;

  @Column(name = "team_id", length = 40)
  private String teamId;

  @Column(name = "designation_jws", length = 16384, nullable = false)
  private String designationJws;

  @Column(name = "acceptance_jws", length = 16384, nullable = false)
  private String acceptanceJws;

  @Column(name = "state", length = 10, nullable = false)
  private String state;

  @Column(name = "until_at")
  private Instant until;

  @Column(name = "accepted_at", nullable = false)
  private Instant acceptedAt;

  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected TeamProxyEntity() {}

  public TeamProxyEntity(String orgId, String roles, String teamId, String designationJws, String acceptanceJws,
      Instant until, Instant acceptedAt) {
    this.orgId = orgId;
    this.roles = roles;
    this.teamId = teamId;
    this.designationJws = designationJws;
    this.acceptanceJws = acceptanceJws;
    this.state = "active";
    this.until = until;
    this.acceptedAt = acceptedAt;
  }

  public String orgId() { return orgId; }
  public String roles() { return roles; }
  public String teamId() { return teamId; }
  public String designationJws() { return designationJws; }
  public String acceptanceJws() { return acceptanceJws; }
  public String state() { return state; }
  public Instant until() { return until; }
  public Instant acceptedAt() { return acceptedAt; }
  public byte[] mac() { return mac; }
  public long version() { return version; }

  public void mac(byte[] mac) { this.mac = mac; }
  public void stop() { this.state = "stopped"; }
  public void renew(String roles, String teamId, String designationJws, String acceptanceJws, Instant until,
      Instant acceptedAt) {
    this.roles = roles;
    this.teamId = teamId;
    this.designationJws = designationJws;
    this.acceptanceJws = acceptanceJws;
    this.until = until;
    this.acceptedAt = acceptedAt;
    this.state = "active";
  }
}
