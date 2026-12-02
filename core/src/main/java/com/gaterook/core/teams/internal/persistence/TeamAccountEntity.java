package com.gaterook.core.teams.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import org.hibernate.annotations.OptimisticLock;

/**
 * Table {@code team_account}: the account this home is signed in to for team features, as the identity provider
 * vouched for it, with its sealed refresh tokens. Absent while signed out.
 */
@Entity
@Table(name = "team_account")
public class TeamAccountEntity {

  public static final int ID = 1;

  @Id
  @Column(name = "id", nullable = false, updatable = false)
  private int id = ID;

  @Column(name = "provider", length = 16, nullable = false)
  private String provider;

  @Column(name = "account_key", length = 200, nullable = false)
  private String accountKey;

  @Column(name = "account_id", length = 64, nullable = false)
  private String accountId;

  @Column(name = "organization", length = 253)
  private String organization;

  @Column(name = "email", length = 320)
  private String email;

  @Column(name = "name", length = 200)
  private String name;

  @Column(name = "device_id", length = 43, nullable = false)
  private String deviceId;

  @Column(name = "idp_refresh")
  private byte[] idpRefresh;

  @Column(name = "session_refresh")
  private byte[] sessionRefresh;

  @Column(name = "session_expires")
  private Instant sessionExpires;

  @Column(name = "revalidate_by")
  private Instant revalidateBy;

  @Column(name = "signed_in_at", nullable = false)
  private Instant signedInAt;

  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected TeamAccountEntity() {}

  public TeamAccountEntity(String provider, String accountKey, String accountId, String deviceId, Instant signedInAt) {
    this.provider = provider;
    this.accountKey = accountKey;
    this.accountId = accountId;
    this.deviceId = deviceId;
    this.signedInAt = signedInAt;
  }

  public String provider() {
    return provider;
  }

  public String accountKey() {
    return accountKey;
  }

  public String accountId() {
    return accountId;
  }

  public String organization() {
    return organization;
  }

  public String email() {
    return email;
  }

  public String name() {
    return name;
  }

  public void profile(String organization, String email, String name) {
    this.organization = organization;
    this.email = email;
    this.name = name;
  }

  public String deviceId() {
    return deviceId;
  }

  public byte[] idpRefresh() {
    return idpRefresh;
  }

  public void idpRefresh(byte[] sealed) {
    this.idpRefresh = sealed;
  }

  public byte[] sessionRefresh() {
    return sessionRefresh;
  }

  public Instant sessionExpires() {
    return sessionExpires;
  }

  public void session(byte[] sealedRefresh, Instant expires) {
    this.sessionRefresh = sealedRefresh;
    this.sessionExpires = expires;
  }

  public Instant revalidateBy() {
    return revalidateBy;
  }

  public void revalidateBy(Instant at) {
    this.revalidateBy = at;
  }

  public Instant signedInAt() {
    return signedInAt;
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
