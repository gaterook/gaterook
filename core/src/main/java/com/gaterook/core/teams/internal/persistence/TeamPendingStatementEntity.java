package com.gaterook.core.teams.internal.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

/** A signed statement awaiting delivery by its original device. */
@Entity
@Table(name = "team_pending_statement")
public class TeamPendingStatementEntity {

  @Id
  @Column(name = "id", nullable = false)
  private String id;

  @Column(name = "device", nullable = false)
  private String device;

  @Column(name = "share_id", nullable = false)
  private String shareId;

  @Column(name = "attempted", columnDefinition = "integer", nullable = false)
  private long attempted;

  @Column(name = "kind", nullable = false)
  private String kind;

  @Column(name = "statement", nullable = false)
  private String statement;
}
