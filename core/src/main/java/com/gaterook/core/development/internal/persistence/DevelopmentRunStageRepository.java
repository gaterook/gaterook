package com.gaterook.core.development.internal.persistence;

import java.util.Collection;
import java.util.List;
import org.springframework.data.jpa.repository.JpaRepository;

/** What the stages of a run left, by round and part. */
public interface DevelopmentRunStageRepository
    extends JpaRepository<DevelopmentRunStageEntity, DevelopmentRunStageEntity.Key> {

  List<DevelopmentRunStageEntity> findByRunIdOrderByStartedAtAsc(String runId);

  /** One stage's part of several runs, for a list. */
  List<DevelopmentRunStageEntity> findByRunIdInAndStageAndPart(Collection<String> runIds, String stage, String part);
}
