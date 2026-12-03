package com.gaterook.core.teams.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import org.hibernate.annotations.OptimisticLock;

/** Table {@code team_pin}: another device this home verified itself, or the tombstone of a revoked one. */
@Entity
@Table(name = "team_pin")
public class TeamPinEntity {

  public static final String PINNED = "pinned";
  public static final String REVOKED = "revoked";

  @Id
  @Column(name = "device_id", length = 43, nullable = false, updatable = false)
  private String deviceId;

  @Column(name = "account_key", length = 200, nullable = false, updatable = false)
  private String accountKey;

  @Column(name = "public_jwk", length = 512, nullable = false, updatable = false)
  private String publicJwk;

  @Column(name = "state", length = 12, nullable = false)
  private String state;

  @Column(name = "certificate_hash", length = 43, nullable = false)
  private String certificateHash;

  @Column(name = "token_iat", nullable = false)
  private Instant tokenIat;

  @Column(name = "first_verified_at", nullable = false, updatable = false)
  private Instant firstVerifiedAt;

  @Column(name = "address_evidence")
  private String addressEvidence;

  public String addressEvidence() { return addressEvidence; }
  public void addressEvidence(String value) { this.addressEvidence = value; }

  @Column(name = "reconfirmed_at")
  private Instant reconfirmedAt;

  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected TeamPinEntity() {}

  public TeamPinEntity(String deviceId, String accountKey, String publicJwk, String certificateHash, Instant tokenIat,
      Instant firstVerifiedAt) {
    this.deviceId = deviceId;
    this.accountKey = accountKey;
    this.publicJwk = publicJwk;
    this.state = PINNED;
    this.certificateHash = certificateHash;
    this.tokenIat = tokenIat;
    this.firstVerifiedAt = firstVerifiedAt;
  }

  public String deviceId() {
    return deviceId;
  }

  public String accountKey() {
    return accountKey;
  }

  public String publicJwk() {
    return publicJwk;
  }

  public String state() {
    return state;
  }

  public void revoke() {
    this.state = REVOKED;
  }

  public String certificateHash() {
    return certificateHash;
  }

  public Instant tokenIat() {
    return tokenIat;
  }

  public Instant firstVerifiedAt() {
    return firstVerifiedAt;
  }

  public Instant reconfirmedAt() {
    return reconfirmedAt;
  }

  public void reconfirmed(String certificateHash, Instant tokenIat) {
    this.certificateHash = certificateHash;
    this.tokenIat = tokenIat;
    this.reconfirmedAt = tokenIat;
  }

  public byte[] mac() {
    return mac;
  }

  public void mac(byte[] mac) {
    this.mac = mac;
  }

  public long version() {
    return version;
  }
}
