package com.gaterook.core.development.internal.persistence;

import com.gaterook.core.platform.Ids;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import java.util.Map;
import java.util.Objects;
import org.hibernate.annotations.JdbcTypeCode;
import org.hibernate.annotations.OptimisticLock;
import org.hibernate.type.SqlTypes;

/**
 * An account on an issue tracker ({@code tk_…}). Its token is not here: it is the secret of owner kind
 * {@code tracker} whose owner id is this row's id. {@code settings} holds only what the tracker's connect form calls
 * non-secret, plus {@code allowPrivate}. The row is under a row MAC: name, kind, address, account and settings decide
 * where a token is sent.
 */
@Entity
@Table(name = "tracker_connection")
public class TrackerConnectionEntity {

  public static final String ID_PREFIX = "tk_";

  @Id
  @Column(name = "id", length = 36, nullable = false, updatable = false)
  private String id;

  @Column(name = "kind", length = 16, nullable = false, updatable = false)
  private String kind;

  @Column(name = "name", length = 64, nullable = false, unique = true)
  private String name;

  @Column(name = "base_url", length = 512, nullable = false)
  private String baseUrl;

  @Column(name = "deployment", length = 16)
  private String deployment;

  @Column(name = "login", length = 256)
  private String login;

  @Column(name = "account_id", length = 128)
  private String accountId;

  @Column(name = "account_name", length = 256)
  private String accountName;

  @JdbcTypeCode(SqlTypes.JSON)
  @Column(name = "settings", nullable = false)
  private Map<String, Object> settings;

  @Column(name = "connected_at", nullable = false)
  private Instant connectedAt;

  /** HMAC of the row; excluded from optimistic locking, so writing it doesn't bump the version it signs. */
  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected TrackerConnectionEntity() {}

  public TrackerConnectionEntity(String id, String kind, String name, String baseUrl, String deployment,
      String login, String accountId, String accountName, Map<String, Object> settings, Instant now) {
    if (!Ids.matches(ID_PREFIX, id)) {
      throw new IllegalArgumentException("Not a ticket system connection id: " + id);
    }
    this.id = id;
    this.kind = Objects.requireNonNull(kind, "kind");
    this.name = Objects.requireNonNull(name, "name");
    this.baseUrl = Objects.requireNonNull(baseUrl, "baseUrl");
    this.deployment = deployment;
    this.login = login;
    this.accountId = accountId;
    this.accountName = accountName;
    this.settings = Objects.requireNonNull(settings, "settings");
    this.connectedAt = Objects.requireNonNull(now, "now");
  }

  public String getId() {
    return id;
  }

  public String getKind() {
    return kind;
  }

  public String getName() {
    return name;
  }

  public String getBaseUrl() {
    return baseUrl;
  }

  public String getDeployment() {
    return deployment;
  }

  public String getLogin() {
    return login;
  }

  public String getAccountId() {
    return accountId;
  }

  public String getAccountName() {
    return accountName;
  }

  public Map<String, Object> getSettings() {
    return settings;
  }

  public Instant getConnectedAt() {
    return connectedAt;
  }

  /** Changes what the person typed again: name, address, login and settings; the account is found out again. */
  public void reconfigure(String name, String baseUrl, String deployment, String login, String accountId,
      String accountName, Map<String, Object> settings) {
    this.name = Objects.requireNonNull(name, "name");
    this.baseUrl = Objects.requireNonNull(baseUrl, "baseUrl");
    this.deployment = deployment;
    this.login = login;
    this.accountId = accountId;
    this.accountName = accountName;
    this.settings = Objects.requireNonNull(settings, "settings");
  }

  public byte[] getMac() {
    return mac;
  }

  public void setMac(byte[] mac) {
    this.mac = mac;
  }

  public long getVersion() {
    return version;
  }
}
