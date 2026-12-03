package com.gaterook.core.development.internal.persistence;

import java.util.List;
import org.springframework.data.jpa.repository.JpaRepository;

/** Table {@code development_scope}. */
public interface DevelopmentScopeRepository extends JpaRepository<DevelopmentScopeEntity, DevelopmentScopeEntity.Key> {

  List<DevelopmentScopeEntity> findByConnectionId(String connectionId);

  List<DevelopmentScopeEntity> findByDefaultAccountId(String defaultAccountId);

  void deleteByConnectionId(String connectionId);
}
