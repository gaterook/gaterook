package com.gaterook.core.teams.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import org.hibernate.annotations.OptimisticLock;

/** Table {@code team_share}: a share this home offers as its source. */
@Entity
@Table(name = "team_share")
public class TeamShareEntity {

  @Id
  @Column(name = "id", length = 40, nullable = false, updatable = false)
  private String id;

  @Column(name = "org_id", length = 40, nullable = false, updatable = false)
  private String orgId;

  @Column(name = "team_id", length = 40, updatable = false)
  private String teamId;

  @Column(name = "endpoint_id", length = 36)
  private String endpointId;

  @Column(name = "mode", length = 8, nullable = false)
  private String mode;

  @Column(name = "env", length = 8, nullable = false, updatable = false)
  private String env;

  @Column(name = "title", length = 80, nullable = false)
  private String title;

  @Column(name = "access", length = 8, nullable = false)
  private String access;

  @Column(name = "updates", length = 8, nullable = false)
  private String updates;

  @Column(name = "approvals", length = 10, nullable = false)
  private String approvals = "host";

  @Column(name = "pairs", length = 65536, nullable = false)
  private String pairs;

  @Column(name = "offer_jws", length = 16384, nullable = false)
  private String offerJws;

  @Column(name = "share_version", nullable = false)
  private long shareVersion;

  @Column(name = "last_promotions", length = 16384)
  private String lastPromotions;

  @Column(name = "catalog_hash", length = 43)
  private String catalogHash;

  /**
   * For a share that moves connections to another computer: what its person confirmed goes sealed with them, and
   * the connections left out because they can't go (docs/teams.md §8), as JSON; {@code null} for a share made before
   * this was asked, whose copies take what they took then.
   */
  @Column(name = "transfers", length = 65536)
  private String transfers;

  @Column(name = "state", length = 10, nullable = false)
  private String state;

  @Column(name = "expires_at", nullable = false)
  private Instant expiresAt;

  @Column(name = "created_at", nullable = false, updatable = false)
  private Instant createdAt;

  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected TeamShareEntity() {}

  public TeamShareEntity(String id, String orgId, String teamId, String endpointId, String mode, String env,
      String title, String access, String updates, String pairs, String offerJws, Instant expiresAt,
      Instant createdAt) {
    this.id = id;
    this.orgId = orgId;
    this.teamId = teamId;
    this.endpointId = endpointId;
    this.mode = mode;
    this.env = env;
    this.title = title;
    this.access = access;
    this.updates = updates;
    this.pairs = pairs;
    this.offerJws = offerJws;
    this.shareVersion = 1;
    this.state = "active";
    this.expiresAt = expiresAt;
    this.createdAt = createdAt;
  }

  public String id() { return id; }
  public String orgId() { return orgId; }
  public String teamId() { return teamId; }
  public String endpointId() { return endpointId; }
  public String mode() { return mode; }
  public void mode(String mode) { this.mode = mode; }
  public String env() { return env; }
  public String title() { return title; }
  public String access() { return access; }
  public String updates() { return updates; }
  /** {@code host}: the host's modes hold calls for its approval; {@code recipient}: only the recipient approves. */
  public String approvals() { return approvals; }
  public void approvals(String approvals) { this.approvals = approvals; }
  public void updates(String updates) { this.updates = updates; }
  public String pairs() { return pairs; }
  public String offerJws() { return offerJws; }
  public long shareVersion() { return shareVersion; }
  public String lastPromotions() { return lastPromotions; }
  public String transfers() { return transfers; }
  public void transfers(String value) { this.transfers = value; }
  public void lastPromotions(String value) { this.lastPromotions = value; }
  public String catalogHash() { return catalogHash; }
  public String state() { return state; }
  public Instant expiresAt() { return expiresAt; }
  public Instant createdAt() { return createdAt; }
  public byte[] mac() { return mac; }
  public long version() { return version; }

  public void mac(byte[] mac) { this.mac = mac; }
  public void state(String state) { this.state = state; }
  public void access(String access) { this.access = access; }
  public void catalog(String hash, long shareVersion) {
    this.catalogHash = hash;
    this.shareVersion = shareVersion;
  }
  public void pairs(String pairs) { this.pairs = pairs; }
  public void offer(String offerJws) { this.offerJws = offerJws; }
  public void endpointGone() { this.endpointId = null; }
}
