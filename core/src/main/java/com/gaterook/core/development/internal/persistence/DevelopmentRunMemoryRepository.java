package com.gaterook.core.development.internal.persistence;

import org.springframework.data.jpa.repository.JpaRepository;

/** The active conversation checkpoint, keyed by the run's stable id. */
public interface DevelopmentRunMemoryRepository extends JpaRepository<DevelopmentRunMemory, String> {}
