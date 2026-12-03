package com.gaterook.core.development.internal.persistence;

import java.util.Collection;
import java.util.List;
import java.util.Optional;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

/** Table {@code development_run_item}. */
public interface DevelopmentRunItemRepository
    extends JpaRepository<DevelopmentRunItemEntity, DevelopmentRunItemEntity.Key> {

  /** The first 500 changes after {@code seq}, in the order they were written; a page sorts them by position. */
  List<DevelopmentRunItemEntity> findTop500ByRunIdAndSeqGreaterThanOrderBySeqAsc(String runId, long seq);

  /** The run's latest sequence number, 0 without items. */
  @Query("select coalesce(max(i.seq), 0) from DevelopmentRunItemEntity i where i.runId = :runId")
  long maxSeq(@Param("runId") String runId);

  /** Items of these kinds still open: a permission request or a question that waits. */
  List<DevelopmentRunItemEntity> findByRunIdAndKindInAndDoneFalse(String runId, Collection<String> kinds);

  /** The most recent item of any of the specified kinds in conversation order. */
  Optional<DevelopmentRunItemEntity> findFirstByRunIdAndKindInOrderByPositionDesc(String runId, Collection<String> kinds);

  Optional<DevelopmentRunItemEntity> findFirstByRunIdAndKindNotInOrderByPositionDesc(String runId, Collection<String> kinds);
}
