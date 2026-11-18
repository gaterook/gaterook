package com.gaterook.core.teams.internal.persistence;

import java.util.List;
import org.springframework.data.jpa.repository.JpaRepository;

public interface TeamRequestRepository extends JpaRepository<TeamRequestEntity, String> {

  List<TeamRequestEntity> findByShareId(String shareId);
}
