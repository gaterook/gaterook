package com.gaterook.core.teams.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import org.hibernate.annotations.OptimisticLock;

/** Table {@code team_request}: a request this home made for a share offered to its person. */
@Entity
@Table(name = "team_request")
public class TeamRequestEntity {

  /** Signed and stored, not yet taken by the Team Service. */
  public static final String SENDING = "sending";
  /** Waits for the person who shared. */
  public static final String PENDING = "pending";
  public static final String APPROVED = "approved";
  public static final String DENIED = "denied";
  /** The person took it back here. */
  public static final String WITHDRAWN = "withdrawn";
  /**
   * The Team Service didn't take it, or nobody can answer it any more: its share ended or its organization was
   * deleted before an answer.
   */
  public static final String FAILED = "failed";

  @Id
  @Column(name = "id", length = 40, nullable = false, updatable = false)
  private String id;

  @Column(name = "invitation_id", length = 40, nullable = false, updatable = false)
  private String invitationId;

  @Column(name = "share_id", length = 40, nullable = false, updatable = false)
  private String shareId;

  @Column(name = "org_id", length = 40, nullable = false, updatable = false)
  private String orgId;

  @Column(name = "team_id", length = 40, updatable = false)
  private String teamId;

  @Column(name = "mode", length = 8, nullable = false, updatable = false)
  private String mode;

  @Column(name = "env", length = 8, nullable = false, updatable = false)
  private String env;

  @Column(name = "title", length = 80, nullable = false, updatable = false)
  private String title;

  @Column(name = "address", length = 320, nullable = false, updatable = false)
  private String address;

  @Column(name = "host_account", length = 200, nullable = false, updatable = false)
  private String hostAccount;

  @Column(name = "host_device", length = 43, nullable = false, updatable = false)
  private String hostDevice;

  @Column(name = "host_name", length = 200, updatable = false)
  private String hostName;

  @Column(name = "host_email", length = 320, updatable = false)
  private String hostEmail;

  @Column(name = "external", nullable = false, updatable = false)
  private boolean external;

  @Column(name = "device_id", length = 43, nullable = false, updatable = false)
  private String deviceId;

  @Column(name = "offer_hash", length = 43, nullable = false, updatable = false)
  private String offerHash;

  @Column(name = "distribution_hash", length = 43, updatable = false)
  private String distributionHash;

  @Column(name = "request_jws", length = 16384, nullable = false, updatable = false)
  private String requestJws;

  @Column(name = "state", length = 10, nullable = false)
  private String state;

  @Column(name = "grant_id", length = 40)
  private String grantId;

  @Column(name = "created_at", nullable = false, updatable = false)
  private Instant createdAt;

  @Column(name = "identity_issued_at", updatable = false)
  private Instant identityIssuedAt;

  @Column(name = "decided_at")
  private Instant decidedAt;

  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected TeamRequestEntity() {}

  public TeamRequestEntity(String id, String invitationId, String shareId, String orgId, String teamId, String mode,
      String env, String title, String address, String hostAccount, String hostDevice, String hostName,
      String hostEmail, boolean external, String deviceId, String offerHash, String requestJws, Instant createdAt,
      Instant identityIssuedAt) {
    this.id = id;
    this.invitationId = invitationId;
    this.shareId = shareId;
    this.orgId = orgId;
    this.teamId = teamId;
    this.mode = mode;
    this.env = env;
    this.title = title;
    this.address = address;
    this.hostAccount = hostAccount;
    this.hostDevice = hostDevice;
    this.hostName = hostName;
    this.hostEmail = hostEmail;
    this.external = external;
    this.deviceId = deviceId;
    this.offerHash = offerHash;
    this.requestJws = requestJws;
    this.state = SENDING;
    this.createdAt = createdAt;
    this.identityIssuedAt = identityIssuedAt;
  }

  public String id() { return id; }
  public String invitationId() { return invitationId; }
  public String shareId() { return shareId; }
  public String orgId() { return orgId; }
  public String teamId() { return teamId; }
  public String mode() { return mode; }
  public String env() { return env; }
  public String title() { return title; }
  public String address() { return address; }
  public String hostAccount() { return hostAccount; }
  public String hostDevice() { return hostDevice; }
  public String hostName() { return hostName; }
  public String hostEmail() { return hostEmail; }
  public boolean external() { return external; }
  public String deviceId() { return deviceId; }
  public String offerHash() { return offerHash; }
  public String distributionHash() { return distributionHash; }
  public void distributionHash(String hash) { this.distributionHash = hash; }
  public String requestJws() { return requestJws; }
  public String state() { return state; }
  public String grantId() { return grantId; }
  public Instant createdAt() { return createdAt; }
  public Instant identityIssuedAt() { return identityIssuedAt; }
  public Instant decidedAt() { return decidedAt; }
  public byte[] mac() { return mac; }
  public long version() { return version; }

  public void mac(byte[] mac) { this.mac = mac; }

  public void state(String state, Instant at) {
    this.state = state;
    this.decidedAt = PENDING.equals(state) ? null : at;
  }

  public void approved(String grantId, Instant at) {
    this.state = APPROVED;
    this.grantId = grantId;
    this.decidedAt = at;
  }
}
