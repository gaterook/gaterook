package com.gaterook.core.development.internal.persistence;

import java.util.Collection;
import java.util.List;
import org.springframework.data.jpa.repository.JpaRepository;

/** A run's place in its stages, keyed by the run's id. */
public interface DevelopmentRunPipelineRepository extends JpaRepository<DevelopmentRunPipelineEntity, String> {

  /** The runs on one of {@code stages} ({@code close}), unverified: the caller verifies each before acting on it. */
  List<DevelopmentRunPipelineEntity> findByStageIn(Collection<String> stages);

  /** The runs on {@code stage} that wait for one of {@code waiting}, unverified, as {@link #findByStageIn}. */
  List<DevelopmentRunPipelineEntity> findByStageAndWaitingIn(String stage, Collection<String> waiting);
}
