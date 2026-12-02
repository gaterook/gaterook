package com.gaterook.core.teams.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import org.hibernate.annotations.OptimisticLock;

/** Table {@code team_grant}: a grant this home holds, as its source or its recipient. */
@Entity
@Table(name = "team_grant")
public class TeamGrantEntity {

  @Id
  @Column(name = "id", length = 40, nullable = false, updatable = false)
  private String id;

  @Column(name = "share_id", length = 40, nullable = false, updatable = false)
  private String shareId;

  @Column(name = "role", length = 10, nullable = false, updatable = false)
  private String role;

  @Column(name = "mode", length = 8, nullable = false, updatable = false)
  private String mode;

  @Column(name = "org_id", length = 40, nullable = false, updatable = false)
  private String orgId;

  @Column(name = "env", length = 8, nullable = false, updatable = false)
  private String env;

  @Column(name = "title", length = 80, nullable = false)
  private String title;

  @Column(name = "counterpart_account", length = 200, nullable = false, updatable = false)
  private String counterpartAccount;

  @Column(name = "counterpart_device", length = 43, nullable = false, updatable = false)
  private String counterpartDevice;

  @Column(name = "counterpart_name", length = 200)
  private String counterpartName;

  @Column(name = "counterpart_email", length = 320)
  private String counterpartEmail;

  @Column(name = "external", nullable = false, updatable = false)
  private boolean external;

  @Column(name = "request_id", length = 40, nullable = false, updatable = false)
  private String requestId;

  @Column(name = "approval_jws", length = 16384, nullable = false)
  private String approvalJws;

  @Column(name = "catalog_hash", length = 43)
  private String catalogHash;

  @Column(name = "share_version", nullable = false)
  private long shareVersion;

  @Column(name = "state", length = 10, nullable = false)
  private String state;

  @Column(name = "window_open", nullable = false)
  private boolean windowOpen;

  @Column(name = "window_until")
  private Instant windowUntil;

  @Column(name = "expires_at", nullable = false)
  private Instant expiresAt;

  @Column(name = "lease_until")
  private Instant leaseUntil;

  @Column(name = "lease_seq")
  private Long leaseSeq;

  @Column(name = "connection_id", length = 36)
  private String connectionId;

  @Column(name = "received_endpoint_id", length = 36)
  private String receivedEndpointId;

  @Column(name = "created_at", nullable = false, updatable = false)
  private Instant createdAt;

  @Column(name = "revoked_at")
  private Instant revokedAt;

  @Column(name = "end_reason", length = 40)
  private String endReason;

  @Column(name = "lease_iat")
  private Instant leaseIat;

  @Column(name = "delivered_version")
  private Long deliveredVersion;

  @Column(name = "archive_delivered_version")
  private Long archiveDeliveredVersion;

  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected TeamGrantEntity() {}

  public TeamGrantEntity(String id, String shareId, String role, String mode, String orgId, String env, String title,
      String counterpartAccount, String counterpartDevice, String counterpartName, String counterpartEmail,
      boolean external, String requestId, String approvalJws, String catalogHash, long shareVersion,
      Instant expiresAt, Instant createdAt) {
    this.id = id;
    this.shareId = shareId;
    this.role = role;
    this.mode = mode;
    this.orgId = orgId;
    this.env = env;
    this.title = title;
    this.counterpartAccount = counterpartAccount;
    this.counterpartDevice = counterpartDevice;
    this.counterpartName = counterpartName;
    this.counterpartEmail = counterpartEmail;
    this.external = external;
    this.requestId = requestId;
    this.approvalJws = approvalJws;
    this.catalogHash = catalogHash;
    this.shareVersion = shareVersion;
    this.state = "live";
    this.expiresAt = expiresAt;
    this.createdAt = createdAt;
  }

  public String id() { return id; }
  public String shareId() { return shareId; }
  public String role() { return role; }
  public String mode() { return mode; }
  public String orgId() { return orgId; }
  public String env() { return env; }
  public String title() { return title; }
  public String counterpartAccount() { return counterpartAccount; }
  public String counterpartDevice() { return counterpartDevice; }
  public String counterpartName() { return counterpartName; }
  public String counterpartEmail() { return counterpartEmail; }
  public boolean external() { return external; }
  public String requestId() { return requestId; }
  public String approvalJws() { return approvalJws; }
  public String catalogHash() { return catalogHash; }
  public long shareVersion() { return shareVersion; }
  public String state() { return state; }
  public boolean windowOpen() { return windowOpen; }
  public Instant windowUntil() { return windowUntil; }
  public Instant expiresAt() { return expiresAt; }
  public Instant leaseUntil() { return leaseUntil; }
  public Long leaseSeq() { return leaseSeq; }
  public String connectionId() { return connectionId; }
  public String receivedEndpointId() { return receivedEndpointId; }
  public Instant createdAt() { return createdAt; }
  public Instant revokedAt() { return revokedAt; }
  public String endReason() { return endReason; }
  /** When the source's device signed the latest lease this home holds for a copy. */
  public Instant leaseIat() { return leaseIat; }
  /** On the source's side: the share version whose package the recipient confirmed with a signed receipt. */
  public Long deliveredVersion() { return deliveredVersion; }
  public Long archiveDeliveredVersion() { return archiveDeliveredVersion; }
  public byte[] mac() { return mac; }
  public long version() { return version; }

  public void mac(byte[] mac) { this.mac = mac; }
  public void state(String state) { this.state = state; }
  public void revoked(Instant at) {
    this.state = "revoked";
    this.revokedAt = at;
    this.windowOpen = false;
    this.windowUntil = null;
  }
  /** Ends the grant for a reason the person can read ({@code source-revoked}, {@code removed-here}, …). */
  public void revoked(Instant at, String reason) {
    revoked(at);
    this.endReason = reason;
  }
  public void window(boolean open, Instant until) {
    this.windowOpen = open;
    this.windowUntil = until;
  }
  public void catalog(String hash, long shareVersion) {
    this.catalogHash = hash;
    this.shareVersion = shareVersion;
  }
  public void approval(String approvalJws) { this.approvalJws = approvalJws; }
  public void lease(Instant until, long seq) {
    this.leaseUntil = until;
    this.leaseSeq = seq;
  }
  /** A lease the source's device signed at {@code iat}, running until {@code until}. */
  public void lease(Instant until, long seq, Instant iat) {
    lease(until, seq);
    this.leaseIat = iat;
  }
  public void delivered(long version) { this.deliveredVersion = version; }
  public void archiveDelivered(long version) { this.archiveDeliveredVersion = version; }
  public void connection(String connectionId) { this.connectionId = connectionId; }
  public void receivedEndpoint(String id) { this.receivedEndpointId = id; }
}
