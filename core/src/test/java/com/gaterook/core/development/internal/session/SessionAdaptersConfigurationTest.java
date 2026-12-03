package com.gaterook.core.development.internal.session;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.internal.agents.AccountStatus;
import com.gaterook.core.development.internal.agents.AgentCatalog;
import com.gaterook.core.development.internal.agents.AgentSpec;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import java.nio.file.Path;
import java.time.Clock;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Every agent of the catalog that isn't Claude Code has a session factory for its protocol. */
class SessionAdaptersConfigurationTest {

  @TempDir
  Path dir;

  @Test
  void theFactoriesCoverTheCatalogsAcpAndCodexAgents() throws Exception {
    AgentProcessLauncher launcher = new AgentProcessLauncher(new ProcessReaper(dir.resolve("p.json")));
    AccountStatus status = new AccountStatus(launcher, dir, AccountStatus.TIMEOUT, Clock.systemUTC());
    SessionAdaptersConfiguration config = new SessionAdaptersConfiguration();
    List<String> protocols = List.of(config.acpSessions(launcher, status).protocol(),
        config.codexAppServerSessions(launcher).protocol());

    assertThat(AgentCatalog.all().stream().map(AgentSpec::protocol).filter(p -> !p.equals("claude-stream")))
        .allMatch(protocols::contains);
    FakeAgents fake = new FakeAgents(dir);
    assertThat(config.acpSessions(launcher, status).create(fake.spec("cursor", AgentSession.Mode.EDIT, null),
        new FakeAgents.Sink())).isInstanceOf(AcpSession.class);
    assertThat(config.codexAppServerSessions(launcher).create(fake.spec("codex", AgentSession.Mode.EDIT, null),
        new FakeAgents.Sink())).isInstanceOf(CodexAppServerSession.class);
  }
}
