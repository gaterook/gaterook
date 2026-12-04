package com.gaterook.core.teams.internal.persistence;

import java.util.List;
import org.springframework.data.jpa.repository.JpaRepository;

public interface TeamOrgEntryRepository extends JpaRepository<TeamOrgEntryEntity, String> {

  List<TeamOrgEntryEntity> findByOrgIdOrderBySeq(String orgId);

  List<TeamOrgEntryEntity> findByOrgIdAndSeqGreaterThanOrderBySeq(String orgId, long seq);

  void deleteByOrgId(String orgId);
}
