package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.internal.agents.AccountStatus;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/** The sessions of the ACP agents (Cursor, GitHub Copilot, Antigravity) and of Codex's app-server. */
@Configuration(proxyBeanMethods = false)
class SessionAdaptersConfiguration {

  /** Cursor's stored sign-in is taken up only when its status command, with the run's account variables, says so. */
  @Bean
  AgentSession.Factory acpSessions(AgentProcessLauncher launcher, AccountStatus status) {
    return new Factory("acp", (spec, sink) -> new AcpSession(spec, sink, launcher, () -> status.check(spec.agent(),
        spec.program(), spec.accountEnv()).state() == AccountStatus.State.SIGNED_IN));
  }

  @Bean
  AgentSession.Factory codexAppServerSessions(AgentProcessLauncher launcher) {
    return new Factory("codex-app-server", (spec, sink) -> new CodexAppServerSession(spec, sink, launcher));
  }

  private record Factory(String protocol, java.util.function.BiFunction<AgentSession.Spec, SessionSink,
      AgentSession> make) implements AgentSession.Factory {

    @Override
    public AgentSession create(AgentSession.Spec spec, SessionSink sink) {
      return make.apply(spec, sink);
    }
  }
}
