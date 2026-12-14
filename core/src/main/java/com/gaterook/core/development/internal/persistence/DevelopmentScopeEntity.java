package com.gaterook.core.development.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.IdClass;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.io.Serializable;
import java.util.Objects;
import org.hibernate.annotations.OptimisticLock;

/**
 * What a person set for one project or repository ({@code scope_key}) of a tracker connection: the folder of its code
 * on this computer (its real path), the branch work starts from, the agent and account that take its issues by default,
 * its rules for agents and its delivery workflows. Under a row MAC.
 */
@Entity
@Table(name = "development_scope")
@IdClass(DevelopmentScopeEntity.Key.class)
public class DevelopmentScopeEntity {

  public record Key(String connectionId, String scopeKey) implements Serializable {}

  @Id
  @Column(name = "connection_id", length = 36, nullable = false, updatable = false)
  private String connectionId;

  @Id
  @Column(name = "scope_key", length = 160, nullable = false, updatable = false)
  private String scopeKey;

  @Column(name = "folder", length = 1024)
  private String folder;

  @Column(name = "base_branch", length = 255)
  private String baseBranch;

  @Column(name = "additional_folders", columnDefinition = "TEXT")
  private String additionalFolders;

  @Column(name = "default_agent", length = 32)
  private String defaultAgent;

  @Column(name = "default_account_id", length = 36)
  private String defaultAccountId;

  /** The rules for agents, a JSON list of {@code {text, from, at}} in the order they were added, or {@code null}. */
  @Column(name = "rules", columnDefinition = "TEXT")
  private String rules;

  /** The delivery workflows, a JSON object of {@code stage} and {@code prod} texts, or {@code null} without any. */
  @Column(name = "delivery_workflows", columnDefinition = "TEXT")
  private String deliveryWorkflows;

  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected DevelopmentScopeEntity() {}

  public DevelopmentScopeEntity(String connectionId, String scopeKey) {
    this.connectionId = Objects.requireNonNull(connectionId, "connectionId");
    this.scopeKey = Objects.requireNonNull(scopeKey, "scopeKey");
  }

  public String getConnectionId() {
    return connectionId;
  }

  public String getScopeKey() {
    return scopeKey;
  }

  public String getFolder() {
    return folder;
  }

  public String getBaseBranch() {
    return baseBranch;
  }

  public String getAdditionalFolders() {
    return additionalFolders;
  }

  public void setAdditionalFolders(String additionalFolders) {
    this.additionalFolders = additionalFolders;
  }

  public String getDefaultAgent() {
    return defaultAgent;
  }

  public String getDefaultAccountId() {
    return defaultAccountId;
  }

  public void setFolder(String folder) {
    this.folder = folder;
  }

  public String getRules() {
    return rules;
  }

  public void setRules(String rules) {
    this.rules = rules;
  }

  public String getDeliveryWorkflows() {
    return deliveryWorkflows;
  }

  public void setDeliveryWorkflows(String deliveryWorkflows) {
    this.deliveryWorkflows = deliveryWorkflows;
  }

  public void set(String baseBranch, String defaultAgent, String defaultAccountId) {
    this.baseBranch = baseBranch;
    this.defaultAgent = defaultAgent;
    this.defaultAccountId = defaultAccountId;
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
