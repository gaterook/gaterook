package com.gaterook.core.development.internal.persistence;

import java.util.Collection;
import java.util.List;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;

/** Table {@code development_run}. */
public interface DevelopmentRunRepository extends JpaRepository<DevelopmentRunEntity, String> {

  List<DevelopmentRunEntity> findAllByOrderByCreatedAtDescIdAsc();

  List<DevelopmentRunEntity> findByIdInOrderByCreatedAtDescIdAsc(Collection<String> ids);

  /** The newest opened run per model for a pre-history account. Only those three signed rows leave SQLite. */
  @Query(value = """
      SELECT r.* FROM development_run r JOIN (
        SELECT id, row_number() OVER (PARTITION BY model ORDER BY created_at DESC, id DESC) AS ordinal
          FROM development_run WHERE account_id = :accountId AND session_id IS NOT NULL
      ) ranked ON ranked.id = r.id
       WHERE ranked.ordinal = 1 ORDER BY r.created_at DESC, r.id DESC LIMIT 3
      """, nativeQuery = true)
  List<DevelopmentRunEntity> recentModelRuns(String accountId);

  List<DevelopmentRunEntity> findByStateIn(Collection<String> states);
}
