package com.gaterook.core.development.internal.persistence;

import java.util.Collection;
import java.util.List;
import org.springframework.data.jpa.repository.JpaRepository;

/** Table {@code development_run}. */
public interface DevelopmentRunRepository extends JpaRepository<DevelopmentRunEntity, String> {

  List<DevelopmentRunEntity> findAllByOrderByCreatedAtDescIdAsc();

  List<DevelopmentRunEntity> findByStateIn(Collection<String> states);
}
