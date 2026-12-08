package com.gaterook.core.development.internal.run;

import com.gaterook.core.approvals.ApprovalService;
import com.gaterook.core.development.IssueDrafts;
import com.gaterook.core.development.RunContextCompressor;
import com.gaterook.core.development.RunContextMaintenance;
import com.gaterook.core.development.RunBrowser;
import com.gaterook.core.development.RunCloseWatch;
import com.gaterook.core.development.RunService;
import com.gaterook.core.development.VerificationEvidence;
import com.gaterook.core.development.TaskUsageLedger;
import com.gaterook.core.development.RunTickets;
import com.gaterook.core.development.TaskSkillRecommender;
import com.gaterook.core.development.TaskSkills;
import com.gaterook.core.development.Trackers;
import com.gaterook.core.development.internal.agents.AgentAccounts;
import com.gaterook.core.development.internal.agents.AgentCatalog;
import com.gaterook.core.development.internal.agents.AgentDetector;
import com.gaterook.core.development.internal.agents.AgentSpec;
import com.gaterook.core.development.internal.git.GitRunner;
import com.gaterook.core.development.internal.git.PullRequestHost;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemRepository;
import com.gaterook.core.development.internal.persistence.DevelopmentRunMemoryRepository;
import com.gaterook.core.development.internal.persistence.DevelopmentRunPipelineRepository;
import com.gaterook.core.development.internal.persistence.DevelopmentRunStageRepository;
import com.gaterook.core.development.internal.persistence.DevelopmentRunRepository;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.session.AgentSession;
import com.gaterook.core.development.internal.session.ClaudeStreamSession;
import com.gaterook.core.development.internal.tracker.TrackerScopes;
import com.gaterook.core.endpoints.EndpointService;
import com.gaterook.core.endpoints.TokenService;
import com.gaterook.core.platform.Bootstrap;
import com.gaterook.core.platform.BuildFlags;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.FileGrants;
import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.RowMac;
import com.gaterook.core.platform.SettingStore;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.ApplicationContext;
import org.springframework.context.ApplicationListener;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.event.ContextClosedEvent;
import org.springframework.core.env.Environment;
import org.springframework.transaction.PlatformTransactionManager;
import tools.jackson.databind.json.JsonMapper;

/**
 * The beans of runs: Claude Code's sessions, the run rows, events and tokens, the ways to a pull request, and the run
 * service.
 */
@Configuration(proxyBeanMethods = false)
class RunsConfiguration {

  @Bean
  ClaudeStreamSession.Factory claudeStreamSessions(AgentProcessLauncher launcher) {
    return ClaudeStreamSession.Factory.forThisComputer(launcher);
  }

  @Bean
  RunEvents developmentRunEvents(EventBus events) {
    return new RunEvents(events);
  }

  @Bean
  RunRows developmentRunRows(DevelopmentRunRepository runs, DevelopmentRunItemRepository items,
      DevelopmentRunMemoryRepository memories, RowMac mac,
      IntegrityAlerts alerts, PlatformTransactionManager transactions, Clock clock) {
    return new RunRows(runs, items, memories, mac, alerts, transactions, clock);
  }

  @Bean
  PipelineRows developmentRunPipelines(DevelopmentRunPipelineRepository pipelines, RowMac mac, IntegrityAlerts alerts,
      PlatformTransactionManager transactions) {
    return new PipelineRows(pipelines, mac, alerts, transactions);
  }

  @Bean
  StageRows developmentRunStages(DevelopmentRunStageRepository stages, RowMac mac, IntegrityAlerts alerts,
      PlatformTransactionManager transactions, JsonMapper json) {
    return new StageRows(stages, mac, alerts, transactions, json);
  }

  /** In development only, never in a release, {@code gateway.development.test-program.<agent>} names its program. */
  @Bean
  RunPrograms runPrograms(AgentDetector detector, Bootstrap bootstrap, Environment environment) {
    Map<String, Path> overrides = new HashMap<>();
    if (bootstrap.dev() && !BuildFlags.RELEASE) {
      for (AgentSpec agent : AgentCatalog.all()) {
        String program = environment.getProperty("gateway.development.test-program." + agent.id());
        if (program != null && !program.isBlank()) {
          overrides.put(agent.id(), Path.of(program));
        }
      }
    }
    return new RunPrograms(detector, overrides);
  }

  @Bean
  RunTokens runTokens(TokenService tokens, ApprovalService approvals, LocalListener listener) {
    return new RunTokens(tokens, approvals, listener);
  }

  /**
   * The GitHub CLI of this computer for hand-offs; in development only, never in a release,
   * {@code gateway.development.test-program.gh} names another program.
   */
  @Bean
  PullRequestHost pullRequestHost(Bootstrap bootstrap, Environment environment) {
    String program = bootstrap.dev() && !BuildFlags.RELEASE
        ? environment.getProperty("gateway.development.test-program.gh") : null;
    return new PullRequestHost(program != null && !program.isBlank() ? new GitRunner(Path.of(program),
        System::getenv) : GitRunner.forProgram("gh").orElse(null));
  }

  /** The process group can receive an interrupt before Spring starts destroying beans. */
  @Bean
  ApplicationListener<ContextClosedEvent> runShutdownListener(RunService runs, ApplicationContext context) {
    return event -> {
      if (event.getApplicationContext() == context) runs.coreStopping();
    };
  }

  @Bean(initMethod = "recover", destroyMethod = "shutdown")
  RunService runService(Trackers trackers, TrackerScopes scopes, AgentAccounts accounts, RunPrograms programs,
      PullRequestHost pullRequests, List<AgentSession.Factory> factories, RunRows rows, PipelineRows pipelines,
      StageRows stageRows, DevelopmentRunItemRepository items, EndpointService endpoints, RunTokens tokens,
      RunTickets tickets,
      FileGrants grants, SettingStore settings, Masker masker, RunEvents events, GatewayPaths paths, Clock clock,
      PlatformTransactionManager transactions, TaskSkills skills, AgentProcessLauncher launcher,
      RunBrowser browser, TaskUsageLedger usageLedger, VerificationEvidence evidence,
      @Value("${gateway.development.user-home:${user.home}}") String userHome,
      @Value("${gateway.development.restart-window:5s}") Duration restartWindow) {
    RunService service = new RunService(trackers, scopes, accounts, programs, GitRunner.forThisComputer().orElse(null),
        pullRequests, factories, rows, pipelines, stageRows, items, endpoints::list, tokens, tickets, grants, settings,
        masker,
        events, paths, clock, transactions, Path.of(userHome), skills,
        new TaskSkillRecommender(launcher, paths.tmp(), masker, TaskSkillRecommender.TIMEOUT), browser,
        restartWindow, usageLedger);
    service.useVerificationEvidence(evidence);
    return service;
  }

  @Bean(initMethod = "start", destroyMethod = "close")
  RunContextMaintenance runContextMaintenance(RunService runs, AgentProcessLauncher launcher, GatewayPaths paths,
      Masker masker, Clock clock) {
    return new RunContextMaintenance(runs,
        new RunContextCompressor(launcher, paths.tmp(), masker, RunContextCompressor.TIMEOUT), clock);
  }

  /** Close follows the pull requests of the runs every {@code gateway.development.close-poll}; {@code 0s}: never. */
  @Bean(initMethod = "start", destroyMethod = "close")
  RunCloseWatch runCloseWatch(RunService runs,
      @Value("${gateway.development.close-poll:60s}") Duration every) {
    return new RunCloseWatch(runs, every);
  }

  @Bean
  IssueDrafts issueDrafts(RunService runs, AgentProcessLauncher launcher, GatewayPaths paths, Masker masker) {
    return new IssueDrafts(runs, launcher, paths.tmp(), masker);
  }
}
