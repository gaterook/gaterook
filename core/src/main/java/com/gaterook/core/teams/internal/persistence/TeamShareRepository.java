package com.gaterook.core.teams.internal.persistence;

import java.util.List;
import org.springframework.data.jpa.repository.JpaRepository;

public interface TeamShareRepository extends JpaRepository<TeamShareEntity, String> {

  List<TeamShareEntity> findByEndpointId(String endpointId);
}
