package com.gaterook.core.teams.internal.persistence;

import java.util.List;
import org.springframework.data.jpa.repository.JpaRepository;

public interface TeamGrantRepository extends JpaRepository<TeamGrantEntity, String> {

  List<TeamGrantEntity> findByShareId(String shareId);

  List<TeamGrantEntity> findByRole(String role);
}
