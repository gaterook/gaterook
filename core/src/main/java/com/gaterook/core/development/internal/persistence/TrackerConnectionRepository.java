package com.gaterook.core.development.internal.persistence;

import java.util.List;
import org.springframework.data.jpa.repository.JpaRepository;

/** Table {@code tracker_connection}. */
public interface TrackerConnectionRepository extends JpaRepository<TrackerConnectionEntity, String> {

  boolean existsByName(String name);

  List<TrackerConnectionEntity> findAllByOrderByNameAsc();
}
