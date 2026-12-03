package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.internal.persistence.TrackerConnectionRepository;
import com.gaterook.core.platform.Bootstrap;
import com.gaterook.core.platform.BuildFlags;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.secrets.SecretService;
import java.time.Clock;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.transaction.PlatformTransactionManager;
import tools.jackson.databind.json.JsonMapper;

/**
 * The sign-in in the browser of the trackers ({@link TrackerSignIns}): GateRook's OAuth apps, its sign-in service
 * ({@value OAuthApps#SIGN_IN_SERVICE}; {@code gateway.development.sign-in.url} points a development core elsewhere,
 * and a release or desktop core ignores it, since the codes and refresh tokens of sign-ins go there) and the tokens of
 * the connections it made.
 */
@Configuration(proxyBeanMethods = false)
class TrackerSignInConfiguration {

  @Bean
  OAuthApps trackerOAuthApps(TrackerHttp http, Bootstrap bootstrap,
      @Value("${gateway.development.sign-in.url:" + OAuthApps.SIGN_IN_SERVICE + "}") String service,
      @Value("${gateway.development.atlassian.api-url:}") String atlassianApi,
      @Value("${gateway.development.github.api-url:}") String githubApi,
      @Value("${gateway.development.atlassian.callback-port:" + OAuthApps.ATLASSIAN_PORT + "}") int atlassianPort) {
    return new OAuthApps(bootstrap.dev() && !BuildFlags.RELEASE ? service : OAuthApps.SIGN_IN_SERVICE, atlassianApi,
        githubApi, atlassianPort, http.loopbackAllowed());
  }

  @Bean
  SignInBroker trackerSignInBroker(OAuthApps apps, TrackerHttp http, JsonMapper json) {
    return new SignInBroker(apps, http, json);
  }

  @Bean
  SignInTokens trackerSignInTokens(OAuthApps apps, SignInBroker broker, SecretService secrets,
      TrackerConnectionRepository connections, EventBus events, Clock clock, JsonMapper json,
      PlatformTransactionManager transactions) {
    return new SignInTokens(apps, broker, secrets, connections, events, clock, json, transactions);
  }

  @Bean
  TrackerSignIns trackerSignIns(OAuthApps apps, SignInBroker broker, SignInTokens tokens,
      TrackerConnections connections, TrackerRegistry registry, TrackerHttp http, EventBus events, Clock clock,
      JsonMapper json) {
    return new TrackerSignIns(apps, broker, tokens, connections, registry, http, events, clock, json);
  }
}
