package com.gaterook.core.development.internal.persistence;

import com.gaterook.core.platform.Ids;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Lob;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import java.util.Objects;
import org.hibernate.annotations.OptimisticLock;

/**
 * A coding agent's run on one issue ({@code dr_…}): where it works (the project's folder, its worktree and branch, the
 * base it started from), which agent and account, the mode, model and effort, its state and the last change of its
 * conversation. Under a row MAC: what decides where the agent works and what it may do can't be changed in
 * {@code gateway.db} by anything but the core.
 */
@Entity
@Table(name = "development_run")
public class DevelopmentRunEntity {

  @Id
  @Column(name = "id", length = 40, nullable = false, updatable = false)
  private String id;
  @Column(name = "connection_id", length = 36, nullable = false, updatable = false)
  private String connectionId;

  @Column(name = "tracker_kind", length = 16, nullable = false, updatable = false)
  private String trackerKind;

  @Column(name = "issue_key", length = 160, nullable = false, updatable = false)
  private String issueKey;

  @Column(name = "issue_url", length = 1024, updatable = false)
  private String issueUrl;

  @Column(name = "issue_summary", length = 512)
  private String issueSummary;

  @Column(name = "scope_key", length = 160, updatable = false)
  private String scopeKey;

  /** The project's folder, real. */
  @Column(name = "folder", length = 1024, nullable = false, updatable = false)
  private String folder;

  @Column(name = "agent", length = 32, nullable = false)
  private String agent;

  @Column(name = "account_id", length = 40)
  private String accountId;

  @Column(name = "state", length = 16, nullable = false)
  private String state;

  @Column(name = "mode", length = 16, nullable = false)
  private String mode;

  @Column(name = "model", length = 128)
  private String model;

  @Column(name = "effort", length = 16)
  private String effort;

  @Column(name = "ultra_mode")
  private Boolean ultraMode;

  @Column(name = "fast_mode")
  private Boolean fastMode;

  @Column(name = "branch", length = 255, nullable = false, updatable = false)
  private String branch;

  @Column(name = "base_branch", length = 255, nullable = false)
  private String baseBranch;

  @Column(name = "base_sha", length = 64)
  private String baseSha;

  /** The run's worktree, real; {@code null} until it is made. */
  @Column(name = "worktree", length = 1024)
  private String worktree;

  /** Signed repository snapshots for a shared workspace. Single-repository runs use the original columns. */
  @Column(name = "repositories", columnDefinition = "TEXT")
  private String repositories;

  /** The agent's own conversation id, for a resume. */
  @Column(name = "session_id", length = 128)
  private String sessionId;

  /** Zero for the original agent conversation. Each switch starts a new item namespace. */
  @Column(name = "agent_generation", nullable = false)
  private long agentGeneration;

  @Column(name = "needs_context", nullable = false)
  private boolean needsContext;

  @Column(name = "switch_context", columnDefinition = "TEXT")
  private String switchContext;

  @Column(name = "switch_position")
  private Long switchPosition;

  /** JSON array of the endpoint ids the agent may use. */
  @Lob
  @Column(name = "endpoints", nullable = false)
  private String endpoints;

  /** JSON array of the ids of the run's endpoint tokens (never a token). */
  @Lob
  @Column(name = "token_ids", nullable = false)
  private String tokenIds;

  @Column(name = "last_seq", nullable = false)
  private long lastSeq;

  /** {@code permission} or {@code question} while the agent waits for the person. */
  @Column(name = "waiting", length = 16)
  private String waiting;

  @Column(name = "error", length = 2000)
  private String error;

  @Column(name = "pr_url", length = 1024)
  private String prUrl;

  @Lob
  @Column(name = "handoff")
  private String handoff;

  @Column(name = "created_at", nullable = false, updatable = false)
  private Instant createdAt;

  @Column(name = "updated_at", nullable = false)
  private Instant updatedAt;

  @Column(name = "ended_at")
  private Instant endedAt;

  /** HMAC of the row ({@code platform.RowMac}); written after the flush that settled {@code version}. */
  @OptimisticLock(excluded = true)
  @Column(name = "mac")
  private byte[] mac;

  @Column(name = "profile_policy", updatable = false)
  private Boolean profilePolicy;

  @Column(name = "turbo_concurrency", updatable = false)
  private Integer turboConcurrency;

  public Integer getTurboConcurrency() { return turboConcurrency; }
  public void setTurboConcurrency(int concurrency) { turboConcurrency = concurrency; }

  public Boolean getProfilePolicy() { return profilePolicy; }

  @Version
  @Column(name = "version", nullable = false)
  private long version;

  protected DevelopmentRunEntity() {}

  public DevelopmentRunEntity(String connectionId, String trackerKind, String issueKey, String issueUrl,
      String issueSummary, String scopeKey, String folder, String agent, String accountId, String mode, String model,
      String effort, String branch, String baseBranch, String endpoints, Instant createdAt) {
    this.id = Ids.next("dr_");
    this.connectionId = Objects.requireNonNull(connectionId, "connectionId");
    this.trackerKind = Objects.requireNonNull(trackerKind, "trackerKind");
    this.issueKey = Objects.requireNonNull(issueKey, "issueKey");
    this.issueUrl = issueUrl;
    this.issueSummary = issueSummary;
    this.scopeKey = scopeKey;
    this.folder = Objects.requireNonNull(folder, "folder");
    this.agent = Objects.requireNonNull(agent, "agent");
    this.accountId = accountId;
    this.state = "starting";
    this.mode = Objects.requireNonNull(mode, "mode");
    this.model = model;
    this.effort = effort;
    this.branch = Objects.requireNonNull(branch, "branch");
    this.baseBranch = Objects.requireNonNull(baseBranch, "baseBranch");
    this.endpoints = Objects.requireNonNull(endpoints, "endpoints");
    this.tokenIds = "[]";
    this.createdAt = Objects.requireNonNull(createdAt, "createdAt");
    this.updatedAt = createdAt;
  }

  public String getId() {
    return id;
  }

  public String getConnectionId() {
    return connectionId;
  }

  public String getTrackerKind() {
    return trackerKind;
  }

  public String getIssueKey() {
    return issueKey;
  }

  public String getIssueUrl() {
    return issueUrl;
  }

  public String getIssueSummary() {
    return issueSummary;
  }

  public void setIssueSummary(String issueSummary) {
    this.issueSummary = issueSummary;
  }

  public String getScopeKey() {
    return scopeKey;
  }

  public String getFolder() {
    return folder;
  }

  public String getAgent() {
    return agent;
  }

  public String getAccountId() {
    return accountId;
  }

  public String getState() {
    return state;
  }

  public void setState(String state) {
    this.state = state;
  }

  public String getMode() {
    return mode;
  }

  public void setMode(String mode) {
    this.mode = mode;
  }

  public String getModel() {
    return model;
  }

  public void setModel(String model) {
    this.model = model;
  }

  public String getEffort() {
    return effort;
  }

  public void setEffort(String effort) {
    this.effort = effort;
  }

  public Boolean getUltraMode() {
    return ultraMode;
  }

  public void setUltraMode(Boolean ultraMode) {
    this.ultraMode = ultraMode;
  }

  public Boolean getFastMode() {
    return fastMode;
  }

  public void setFastMode(Boolean fastMode) {
    this.fastMode = fastMode;
  }

  public String getBranch() {
    return branch;
  }

  public String getBaseBranch() {
    return baseBranch;
  }

  public void setBaseBranch(String baseBranch) {
    this.baseBranch = Objects.requireNonNull(baseBranch);
  }

  public String getBaseSha() {
    return baseSha;
  }

  public void setBaseSha(String baseSha) {
    this.baseSha = baseSha;
  }

  public String getWorktree() {
    return worktree;
  }

  public void setWorktree(String worktree) {
    this.worktree = worktree;
  }

  public String getRepositories() {
    return repositories;
  }

  public void setRepositories(String repositories) {
    this.repositories = repositories;
  }

  public void switchAgent(String agent, String accountId, String switchContext, long position) {
    this.agent = Objects.requireNonNull(agent);
    this.accountId = Objects.requireNonNull(accountId);
    this.sessionId = null;
    this.model = null;
    this.effort = null;
    this.ultraMode = null;
    this.fastMode = null;
    this.agentGeneration++;
    this.needsContext = true;
    this.switchContext = switchContext;
    this.switchPosition = position;
  }

  public long getAgentGeneration() {
    return agentGeneration;
  }

  public boolean needsContext() {
    return needsContext;
  }

  public String getSwitchContext() {
    return switchContext;
  }

  public Long getSwitchPosition() {
    return switchPosition;
  }

  public void contextSent() {
    needsContext = false;
    switchContext = null;
  }

  public String getSessionId() {
    return sessionId;
  }

  public void setSessionId(String sessionId) {
    this.sessionId = sessionId;
  }

  public String getEndpoints() {
    return endpoints;
  }

  public void setEndpoints(String endpoints) {
    this.endpoints = endpoints;
  }

  public String getTokenIds() {
    return tokenIds;
  }

  public void setTokenIds(String tokenIds) {
    this.tokenIds = tokenIds;
  }

  public long getLastSeq() {
    return lastSeq;
  }

  public void setLastSeq(long lastSeq) {
    this.lastSeq = lastSeq;
  }

  public String getWaiting() {
    return waiting;
  }

  public void setWaiting(String waiting) {
    this.waiting = waiting;
  }

  public String getError() {
    return error;
  }

  public void setError(String error) {
    this.error = error;
  }

  public String getPrUrl() {
    return prUrl;
  }

  public String getHandoff() {
    return handoff;
  }

  public Instant getCreatedAt() {
    return createdAt;
  }

  public Instant getUpdatedAt() {
    return updatedAt;
  }

  public void setUpdatedAt(Instant updatedAt) {
    this.updatedAt = updatedAt;
  }

  public Instant getEndedAt() {
    return endedAt;
  }

  public void setEndedAt(Instant endedAt) {
    this.endedAt = endedAt;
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
