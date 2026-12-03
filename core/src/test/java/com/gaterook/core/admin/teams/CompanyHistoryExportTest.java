package com.gaterook.core.admin.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.gaterook.core.platform.FileGrants;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.Organizations;
import com.gaterook.teams.protocol.TeamsJson;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class CompanyHistoryExportTest {
  @Test
  void exportsVerifiedRowsWithoutProofsAndRequiresARealFileGrant(@TempDir Path folder) throws Exception {
    var organizations = mock(Organizations.class);
    var org = mock(Organizations.Org.class);
    when(organizations.get("acme")).thenReturn(org);
    when(org.role()).thenReturn("member");
    when(org.followed()).thenReturn(true);
    when(org.name()).thenReturn(" =Acme");
    when(org.key()).thenReturn(mock(Organizations.Key.class));
    var fields = TeamsJson.object().put("address", "a@example.test").put("certificate", "fixture-identity-proof");
    when(organizations.history("acme")).thenReturn(List.of(new Organizations.HistoryEntry(1, Instant.EPOCH,
        "member.invite", List.of("a@example.test"), fields, "signed-operation")));
    var grants = new FileGrants(Clock.systemUTC());
    var exporter = new CompanyHistoryExport(organizations, grants, TeamsJson.MAPPER);
    var browser = exporter.export("acme", new CompanyHistoryExport.Request("csv", null));
    assertThat(browser.content()).contains("\"' =Acme\"", "member.invite", "a@example.test").doesNotContain("fixture-identity-proof");
    var file = folder.resolve("history.jsonl");
    var grant = grants.grant(file, FileGrants.Purpose.AUDIT_EXPORT);
    var save = new CompanyHistoryExport.Request("jsonl", grant);
    assertThat(exporter.export("acme", save).rows()).isEqualTo(1);
    assertThat(TeamsJson.MAPPER.readTree(Files.readString(file)).path("status").asString()).isEqualTo("Verified");
    assertThatThrownBy(() -> exporter.export("acme", save)).isInstanceOf(ProblemException.class);
    when(org.role()).thenReturn(null);
    assertThatThrownBy(() -> exporter.export("acme", new CompanyHistoryExport.Request("jsonl", null)))
        .isInstanceOf(ProblemException.class);
  }
}
