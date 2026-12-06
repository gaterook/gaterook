package com.gaterook.core.development.internal.persistence;

import org.springframework.data.jpa.repository.JpaRepository;

/** A run's place in its stages, keyed by the run's id. */
public interface DevelopmentRunPipelineRepository extends JpaRepository<DevelopmentRunPipelineEntity, String> {}
