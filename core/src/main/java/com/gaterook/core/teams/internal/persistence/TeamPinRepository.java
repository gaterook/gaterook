package com.gaterook.core.teams.internal.persistence;

import java.util.List;
import org.springframework.data.jpa.repository.JpaRepository;

/** Table {@code team_pin}. */
public interface TeamPinRepository extends JpaRepository<TeamPinEntity, String> {

  List<TeamPinEntity> findByAccountKey(String accountKey);
}
