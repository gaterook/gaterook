package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.gaterook.core.platform.HmacKeys;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.time.Instant;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamCopyEntity;
import com.gaterook.teams.protocol.Distribution;
import com.gaterook.teams.protocol.Statements;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.sqlite.SQLiteDataSource;

class HostArchivesTest {
  private static final Instant NOW = Instant.parse("2026-03-01T10:00:00Z");
  private static final String ROOT = "sh_1234567890123456789012";

  @Test
  void pinsOneOwnerPayloadAcrossRestartsAndRejectsAnotherSignerContentContextOrEarlierVersion(@TempDir Path home) {
    var owner = DeviceKey.generate(new SecureRandom());
    var accounts = mock(TeamAccounts.class);
    when(accounts.key()).thenReturn(owner);
    var share = mock(TeamShareEntity.class);
    when(share.orgId()).thenReturn("org12345678");
    when(share.id()).thenReturn(ROOT);
    when(share.env()).thenReturn("dev");
    when(share.expiresAt()).thenReturn(NOW.plusSeconds(3600));
    when(share.shareVersion()).thenReturn(1L);
    var original = TeamsJson.object().put("credential", "example").put("limit", 2.5).put("tool", "read-only");
    var issuer = open(home.resolve("owner.sqlite"), accounts);
    var first = issuer.issue(share, original, false);
    assertThat(open(home.resolve("upgraded-v1.sqlite"), accounts).issue(share, original, true).version()).isEqualTo(2);
    assertThat(issuer.issue(share, original, false)).isEqualTo(first);
    var context = new HostArchives.Context(share.orgId(), null, ROOT, owner.id(), owner.publicKey(), "dev", NOW.plusSeconds(900));
    var counter = new AtomicInteger();
    var path = home.resolve("receiver.sqlite");
    open(path, accounts).accept(context, first.proof(), 1, original, counter::incrementAndGet);
    var restarted = open(path, accounts);
    assertThat(restarted.forward(context, 1, original)).isEqualTo(first.proof());
    var changed = original.deepCopy().put("tool", "write");
    assertThatThrownBy(() -> restarted.accept(context, first.proof(), 1, changed, counter::incrementAndGet))
        .isInstanceOf(ProtocolException.class);
    var other = DeviceKey.generate(new SecureRandom());
    var wrongSigner = new HostArchives.Context(share.orgId(), null, ROOT, other.id(), other.publicKey(), "dev", context.until());
    assertThatThrownBy(() -> restarted.accept(wrongSigner, first.proof(), 1, original, counter::incrementAndGet))
        .isInstanceOf(ProtocolException.class);
    var wrongEnv = new HostArchives.Context(share.orgId(), null, ROOT, owner.id(), owner.publicKey(), "prod", context.until());
    assertThatThrownBy(() -> restarted.accept(wrongEnv, first.proof(), 1, original, counter::incrementAndGet))
        .isInstanceOf(ProtocolException.class);
    var competing = open(home.resolve("competing.sqlite"), accounts).issue(share, changed, false);
    assertThatThrownBy(() -> restarted.accept(context, competing.proof(), 1, changed, counter::incrementAndGet))
        .isInstanceOf(ProtocolException.class);
    var next = issuer.issue(share, original.deepCopy().put("credential", "rotated"), true);
    assertThat(next.version()).isEqualTo(2);
    restarted.accept(context, next.proof(), 2, original.deepCopy().put("credential", "rotated"), counter::incrementAndGet);
    assertThatThrownBy(() -> restarted.accept(context, first.proof(), 1, original, counter::incrementAndGet))
        .isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> restarted.accept(context, null, 3, original, counter::incrementAndGet))
        .isInstanceOf(ProtocolException.class);
    var grant = mock(TeamGrantEntity.class);
    var row = mock(TeamCopyEntity.class);
    var plan = new Distribution(ROOT,
        new Distribution.Audience("organization", List.of(), List.of()),
        List.of(new Distribution.Participant("sam@company.example", "host")), "anytime", "host", null, 1);
    var approval = TeamsJson.object();
    approval.putObject("terms").set("distribution", plan.toJson());
    String org = share.orgId();
    String signedApproval = Statements.sign(owner, Statements.Type.APPROVAL, org, null, approval, NOW, new SecureRandom()).jws();
    when(grant.approvalJws()).thenReturn(signedApproval);
    when(grant.orgId()).thenReturn(org);
    when(grant.counterpartDevice()).thenReturn(owner.id());
    when(grant.env()).thenReturn("dev");
    when(row.appliedVersion()).thenReturn(1L);
    when(row.shareVersion()).thenReturn(1L);
    assertThat(restarted.current(grant, row)).isFalse();
    assertThat(restarted.materializable(grant, row)).isFalse();
    when(row.shareVersion()).thenReturn(2L);
    assertThat(restarted.materializable(grant, row)).isTrue();
    assertThat(restarted.current(grant, row)).isFalse();
    when(row.appliedVersion()).thenReturn(2L);
    assertThat(restarted.current(grant, row)).isTrue();
    assertThat(counter).hasValue(2);
  }

  @Test
  void theCopyCodecPreservesDistinctHighPrecisionNumbersInAnOwnersSignedConfiguration() {
    var payload = "{\"content\":{\"threshold\":0.123456789012345678901}}".getBytes(java.nio.charset.StandardCharsets.UTF_8);
    assertThat(CopyPackages.content(payload).path("threshold").decimalValue())
        .isEqualByComparingTo("0.123456789012345678901");
  }

  private static HostArchives open(Path file, TeamAccounts accounts) {
    var database = new SQLiteDataSource();
    database.setUrl("jdbc:sqlite:" + file);
    new JdbcTemplate(database).execute("CREATE TABLE IF NOT EXISTS team_host_archive(scope TEXT PRIMARY KEY, manifest BLOB NOT NULL)");
    var keys = mock(HmacKeys.class);
    when(keys.mac(any(), any())).thenAnswer(call -> new byte[32]);
    var time = mock(TrustedTime.class);
    when(time.now()).thenReturn(NOW);
    when(time.reference()).thenReturn(NOW);
    return new HostArchives(database, new TeamSeal(keys), accounts, new TeamWrites(new DataSourceTransactionManager(database)), time);
  }
}
