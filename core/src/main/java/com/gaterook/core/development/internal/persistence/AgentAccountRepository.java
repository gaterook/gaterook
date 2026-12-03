package com.gaterook.core.development.internal.persistence;

import java.util.List;
import org.springframework.data.jpa.repository.JpaRepository;

/** Table {@code agent_account}. */
public interface AgentAccountRepository extends JpaRepository<AgentAccountEntity, String> {

  List<AgentAccountEntity> findByAgentOrderByCreatedAtAscIdAsc(String agent);
}
