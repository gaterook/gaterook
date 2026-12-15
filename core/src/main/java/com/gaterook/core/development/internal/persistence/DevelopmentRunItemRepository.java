package com.gaterook.core.development.internal.persistence;

import java.util.Collection;
import java.util.List;
import java.util.Optional;
import org.springframework.data.domain.Pageable;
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

  /** A mode change, an idle program closing or a usage report does not start a new reply wait. */
  @Query("""
      select coalesce(max(i.seq), 0) from DevelopmentRunItemEntity i
      where i.runId = :runId and i.kind not in ('notice', 'usage')
      """)
  long replySeq(@Param("runId") String runId);

  /** Items of these kinds still open: a permission request or a question that waits. */
  List<DevelopmentRunItemEntity> findByRunIdAndKindInAndDoneFalse(String runId, Collection<String> kinds);

  List<DevelopmentRunItemEntity> findByRunIdAndKindOrderByPositionAsc(String runId, String kind);

  /** The most recent item of any of the specified kinds in conversation order. */
  Optional<DevelopmentRunItemEntity> findFirstByRunIdAndKindInOrderByPositionDesc(String runId, Collection<String> kinds);

  Optional<DevelopmentRunItemEntity> findFirstByRunIdAndKindOrderByPositionAsc(String runId, String kind);

  Optional<DevelopmentRunItemEntity> findFirstByRunIdAndKindNotInOrderByPositionDesc(String runId, Collection<String> kinds);

  interface HistoryItem {
    String getItemId();
    long getSeq();
    long getPosition();
    String getKind();
    String getPayload();
    boolean isDone();
    byte[] getContextMac();
  }

  interface ConversationItem {
    long getPosition();
    String getKind();
    String getPayload();
  }

  // Unsigned legacy dialogue was never sent to the model. Keep it available for explicit local review.
  @Query("""
      select i.position as position, i.kind as kind, i.payload as payload from DevelopmentRunItemEntity i
      where i.runId = :id and i.kind in :kinds and i.position > :position and
        (i.contextGeneration is null or (i.contextGeneration = :generation and i.seq > :after))
      order by i.position
      """)
  List<ConversationItem> reviewHistory(String id, Collection<String> kinds, long generation, long position,
      long after, Pageable page);

  List<HistoryItem> findTop64ByRunIdAndContextGenerationAndContextMacIsNotNullAndSeqGreaterThanOrderBySeqAsc(
      String runId, long generation, long after);

  /** Dialogue signed for one agent generation after {@code position} and changed after {@code after}, in order. */
  @Query("""
      select i from DevelopmentRunItemEntity i
      where i.runId = :id and i.kind in :kinds and i.contextGeneration = :generation and i.contextMac is not null
        and i.position > :position and i.seq > :after
      order by i.position
      """)
  List<DevelopmentRunItemEntity> signedHistory(String id, Collection<String> kinds, long generation, long position,
      long after, Pageable page);

  /** Dialogue signed for one agent generation between {@code start} and {@code before}, newest first. */
  @Query("""
      select i from DevelopmentRunItemEntity i
      where i.runId = :id and i.kind in :kinds and i.contextGeneration = :generation and i.contextMac is not null
        and i.position > :start and i.position < :before
      order by i.position desc
      """)
  List<DevelopmentRunItemEntity> signedBefore(String id, Collection<String> kinds, long generation, long start,
      long before, Pageable page);

  @Query(value = """
      SELECT coalesce(sum(length(cast(payload AS blob)) + 32), 0) FROM development_run_item
      WHERE run_id = :id AND context_generation = :generation AND context_mac IS NOT NULL AND seq > :after
      """, nativeQuery = true)
  long contextBytes(String id, long generation, long after);
}
