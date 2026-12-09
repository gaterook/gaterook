package com.gaterook.core.development.internal;

import com.gaterook.connectors.support.LocalPrograms;
import com.gaterook.connectors.support.egress.EgressClients;
import com.gaterook.core.development.DevelopmentAgents;
import com.gaterook.core.development.RunService;
import com.gaterook.core.development.internal.agents.AccountLogin;
import com.gaterook.core.development.internal.agents.AccountStatus;
import com.gaterook.core.development.internal.agents.AgentAccounts;
import com.gaterook.core.development.internal.agents.AgentDetector;
import com.gaterook.core.development.internal.agents.Jobs;
import com.gaterook.core.development.internal.install.AgentInstaller;
import com.gaterook.core.development.internal.install.GuardedScriptFetcher;
import com.gaterook.core.development.internal.install.InstallCatalog;
import com.gaterook.core.development.internal.persistence.AgentAccountRepository;
import com.gaterook.core.development.internal.process.AgentProcessLauncher;
import com.gaterook.core.development.internal.process.ProcessReaper;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.development.internal.session.AgentModelCatalog;
import com.gaterook.core.platform.Bootstrap;
import com.gaterook.core.platform.BuildFlags;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.RowMac;
import com.gaterook.core.platform.SetupChangeRecorder;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.ApplicationListener;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/** The Development module's beans: coding agents, their accounts, sign-ins and installers. */
@Configuration(proxyBeanMethods = false)
class DevelopmentConfiguration {

  /** Stops what a crashed core left, once, before anything starts; stops what this core runs when it ends. */
  @Bean(destroyMethod = "stopAll")
  ProcessReaper developmentProcessReaper(GatewayPaths paths) {
    ProcessReaper reaper = new ProcessReaper(paths.run().resolve("development-processes.json"));
    reaper.reapOrphans();
    return reaper;
  }

  @Bean
  AgentProcessLauncher agentProcessLauncher(ProcessReaper reaper) {
    return new AgentProcessLauncher(reaper);
  }

  /**
   * The programs of this computer. In development only, never in a release, {@code gateway.development.test-programs}
   * names a folder to look in instead, so tests run fake agents and never this computer's.
   */
  @Bean
  AgentDetector agentDetector(AgentProcessLauncher launcher, GatewayPaths paths, Bootstrap bootstrap,
      Environment environment) {
    String folder = bootstrap.dev() && !BuildFlags.RELEASE
        ? environment.getProperty("gateway.development.test-programs") : null;
    return folder == null || folder.isBlank() ? AgentDetector.forThisComputer(launcher, paths.tmp())
        : AgentDetector.inFolder(Path.of(folder), launcher, paths.tmp());
  }

  @Bean
  AccountStatus accountStatus(AgentProcessLauncher launcher, GatewayPaths paths, Clock clock) {
    return new AccountStatus(launcher, paths.tmp(), AccountStatus.TIMEOUT, clock);
  }

  @Bean
  AgentAccounts agentAccounts(AgentAccountRepository repository, RowMac mac, IntegrityAlerts alerts,
      GatewayPaths paths, Clock clock, PlatformTransactionManager transactions, RunRows runs, Masker masker,
      @Value("${gateway.development.user-home:${user.home}}") String userHome) {
    return new AgentAccounts(repository, mac, alerts, paths, Path.of(userHome), System::getenv, clock, transactions,
        runs, masker);
  }

  @Bean
  Jobs developmentJobs(Masker masker, EventBus events, Clock clock) {
    return new Jobs(masker, events, clock);
  }

  @Bean
  AgentInstaller agentInstaller(EgressClients egress, AgentProcessLauncher launcher, Jobs jobs, GatewayPaths paths,
      Clock clock, SetupChangeRecorder changes, PlatformTransactionManager transactions,
      org.springframework.beans.factory.ObjectProvider<DevelopmentAgents> agents) {
    TransactionTemplate tx = new TransactionTemplate(transactions);
    return new AgentInstaller(InstallCatalog.standard(), InstallCatalog.Os.current(),
        new GuardedScriptFetcher(GuardedScriptFetcher.egress(egress)), AgentInstaller.systemInterpreters(), launcher,
        jobs, paths, clock, change -> tx.executeWithoutResult(s -> changes.record(change)), LocalPrograms::refresh,
        agent -> agents.getObject().detectAgain(agent), AgentInstaller.TIMEOUT);
  }

  @Bean
  AccountLogin accountLogin(AgentAccounts accounts, AgentDetector detector, AgentProcessLauncher launcher, Jobs jobs,
      GatewayPaths paths, org.springframework.beans.factory.ObjectProvider<DevelopmentAgents> agents) {
    return new AccountLogin(accounts, detector, launcher, jobs, System::getenv, paths.tmp(),
        Duration.ofMinutes(10), accountId -> agents.getObject().checkSignIn(accountId));
  }

  @Bean(destroyMethod = "close")
  DevelopmentAgents developmentAgents(AgentDetector detector, AgentAccounts accounts, AccountStatus status,
      AccountLogin login, AgentInstaller installer, Jobs jobs, EventBus events, AgentProcessLauncher launcher,
      GatewayPaths paths, Masker masker, Clock clock,
      @Value("${gateway.development.user-home:${user.home}}") String userHome,
      org.springframework.beans.factory.ObjectProvider<RunService> runs) {
    return new DevelopmentAgents(detector, accounts, status, login, installer, jobs, events, System::getenv,
        Path.of(userHome), (id, removal) -> {
          RunService service = runs.getIfAvailable();
          if (service == null) {
            removal.run();
          } else {
            service.removeAccount(id, removal);
          }
        }, new AgentModelCatalog(launcher, paths.tmp(), masker, AgentModelCatalog.TIMEOUT), clock);
  }

  /** Preloads model lists for connected AI IDEs in the background once the core is ready. */
  @Bean
  ApplicationListener<ApplicationReadyEvent> developmentModelPreloader(DevelopmentAgents agents,
      @Value("${gateway.development.preload-models:true}") boolean preloadModels) {
    return event -> {
      if (preloadModels) agents.startBackgroundPreload();
    };
  }
}
