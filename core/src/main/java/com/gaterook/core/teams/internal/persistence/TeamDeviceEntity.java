package com.gaterook.core.teams.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import org.hibernate.annotations.OptimisticLock;

/** Table {@code team_device}: the one device key of this home; the private half is sealed. */
@Entity
@Table(name = "team_device")
public class TeamDeviceEntity {

  public static final int ID = 1;

  @Id
  @Column(name = "id", nullable = false, updatable = false)
  private int id = ID;

  @Column(name = "device_id", length = 43, nullable = false)
  private String deviceId;

  @Column(name = "public_key", nullable = false)
  private byte[] publicKey;

  @Column(name = "private_key", nullable = false)
  private byte[] privateKey;

  @Column(name = "account_key", length = 200)
  private String accountKey;

  @Column(name = "account_label", length = 320)
  private String accountLabel;

  @Column(name = "created_at", nullable = false)
  private Instant createdAt;

  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected TeamDeviceEntity() {}

  public TeamDeviceEntity(String deviceId, byte[] publicKey, byte[] sealedPrivateKey, Instant createdAt) {
    this.deviceId = deviceId;
    this.publicKey = publicKey;
    this.privateKey = sealedPrivateKey;
    this.createdAt = createdAt;
  }

  public void replace(String deviceId, byte[] publicKey, byte[] sealedPrivateKey, Instant createdAt) {
    this.deviceId = deviceId;
    this.publicKey = publicKey;
    this.privateKey = sealedPrivateKey;
    this.createdAt = createdAt;
    this.accountKey = null;
    this.accountLabel = null;
  }

  public int id() {
    return id;
  }

  public String deviceId() {
    return deviceId;
  }

  public byte[] publicKey() {
    return publicKey;
  }

  public byte[] privateKey() {
    return privateKey;
  }

  public String accountKey() {
    return accountKey;
  }

  public String accountLabel() {
    return accountLabel;
  }

  public void account(String accountKey, String accountLabel) {
    this.accountKey = accountKey;
    this.accountLabel = accountLabel;
  }

  public Instant createdAt() {
    return createdAt;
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
