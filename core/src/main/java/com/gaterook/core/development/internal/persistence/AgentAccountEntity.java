package com.gaterook.core.development.internal.persistence;

import com.gaterook.core.platform.Ids;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import java.util.Objects;
import org.hibernate.annotations.OptimisticLock;

/**
 * An account of a coding agent ({@code aa_…}): a folder the agent's program keeps its sign-in in. The usual account
 * has no folder of its own here ({@code null}): it is the program's default.
 */
@Entity
@Table(name = "agent_account")
public class AgentAccountEntity {

  @Id
  @Column(name = "id", length = 40, nullable = false, updatable = false)
  private String id;

  @Column(name = "agent", length = 16, nullable = false, updatable = false)
  private String agent;

  @Column(name = "name", length = 64, nullable = false)
  private String name;

  @Column(name = "folder", length = 1024, updatable = false)
  private String folder;

  @Column(name = "usual", nullable = false, updatable = false)
  private boolean usual;

  @Column(name = "is_default", nullable = false)
  private boolean isDefault;

  /** Who the agent says is signed in. Reported by the program, not verified by GateRook. */
  @Column(name = "signed_in_as", length = 256)
  private String signedInAs;

  @Column(name = "plan", length = 64)
  private String plan;

  @Column(name = "limited_until")
  private Instant limitedUntil;

  /** The three distinct most recently used model IDs, newline-separated. An empty ID selects the agent default. */
  @OptimisticLock(excluded = true) // Picker activity does not invalidate an open account-management form.
  @Column(name = "recent_models", length = 386)
  private String recentModels;

  /** The effort last used with the first model in the history. Null selects the agent default. */
  @OptimisticLock(excluded = true)
  @Column(name = "recent_effort", length = 8)
  private String recentEffort;

  @OptimisticLock(excluded = true)
  @Column(name = "last_used_at")
  private Instant lastUsedAt;

  @Column(name = "created_at", nullable = false, updatable = false)
  private Instant createdAt;

  /** HMAC of the row ({@code platform.RowMac}); written after the flush that settled {@code version}. */
  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected AgentAccountEntity() {}

  public AgentAccountEntity(String agent, String name, String folder, boolean usual, boolean isDefault, Instant now) {
    this.id = Ids.next("aa_");
    this.agent = Objects.requireNonNull(agent, "agent");
    this.name = Objects.requireNonNull(name, "name");
    this.folder = folder;
    this.usual = usual;
    this.isDefault = isDefault;
    this.createdAt = Objects.requireNonNull(now, "now");
  }

  public String getId() {
    return id;
  }

  public String getAgent() {
    return agent;
  }

  public String getName() {
    return name;
  }

  public void setName(String name) {
    this.name = Objects.requireNonNull(name, "name");
  }

  public String getFolder() {
    return folder;
  }

  public boolean isUsual() {
    return usual;
  }

  public boolean isDefault() {
    return isDefault;
  }

  public void setDefault(boolean isDefault) {
    this.isDefault = isDefault;
  }

  public String getSignedInAs() {
    return signedInAs;
  }

  public void setSignedInAs(String signedInAs) {
    this.signedInAs = signedInAs;
  }

  public String getPlan() {
    return plan;
  }

  public Instant getLimitedUntil() {
    return limitedUntil;
  }

  public String getRecentModels() {
    return recentModels;
  }

  public void setRecentModels(String recentModels) {
    this.recentModels = recentModels;
  }

  public String getRecentEffort() {
    return recentEffort;
  }

  public void setRecentEffort(String recentEffort) {
    this.recentEffort = recentEffort;
  }

  public Instant getLastUsedAt() {
    return lastUsedAt;
  }

  public void setLastUsedAt(Instant lastUsedAt) {
    this.lastUsedAt = lastUsedAt;
  }

  public Instant getCreatedAt() {
    return createdAt;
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
