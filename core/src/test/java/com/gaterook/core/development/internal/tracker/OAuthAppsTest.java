package com.gaterook.core.development.internal.tracker;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.gaterook.core.platform.Bootstrap;
import org.junit.jupiter.api.Test;

/** Where a sign-in's code and tokens may go: the sign-in service's origin, the providers' APIs, and the forms. */
class OAuthAppsTest {

  @Test
  void theServiceIsAnHttpsOriginOrHttpOnThisComputer() {
    assertThat(new OAuthApps("https://gaterook.com", "", "", 47465, false).service()).isEqualTo("https://gaterook.com");
    assertThat(new OAuthApps("https://gaterook.com/", "", "", 47465, false).service())
        .isEqualTo("https://gaterook.com");
    for (String local : new String[] {"http://127.0.0.1:8080", "http://localhost:8080", "http://[::1]:8080"}) {
      assertThat(new OAuthApps(local, "", "", 47465, false).service()).isEqualTo(local);
    }
    for (String refused : new String[] {"http://gaterook.com", "http://10.0.0.5", "ftp://gaterook.com",
        "https://gaterook.com/api", "https://gaterook.com?x=1", "https://gaterook.com#x", "https://user@gaterook.com",
        "gaterook.com", "", "https://", "http://127.0.0.1.example.test"}) {
      assertThatThrownBy(() -> new OAuthApps(refused, "", "", 47465, false)).as(refused)
          .isInstanceOf(IllegalArgumentException.class).hasMessageContaining("gateway.development.sign-in.url");
    }
  }

  @Test
  void onlyADevelopmentCoreSendsSignInsToAnotherService() {
    // The codes and refresh tokens of sign-ins go there: a desktop or release core always uses GateRook's.
    Bootstrap bootstrap = mock(Bootstrap.class);
    TrackerHttp http = mock(TrackerHttp.class);
    TrackerSignInConfiguration configuration = new TrackerSignInConfiguration();
    String elsewhere = "https://sign-in.example.test";

    assertThat(configuration.trackerOAuthApps(http, bootstrap, elsewhere, "", "", 47465).service())
        .isEqualTo(OAuthApps.SIGN_IN_SERVICE);
    when(bootstrap.dev()).thenReturn(true);
    assertThat(configuration.trackerOAuthApps(http, bootstrap, elsewhere, "", "", 47465).service())
        .isEqualTo(elsewhere);
  }

  @Test
  void theTokenCallsGoToTheServiceByProvider() {
    OAuthApps apps = new OAuthApps(OAuthApps.SIGN_IN_SERVICE, "", "", OAuthApps.ATLASSIAN_PORT, false);

    assertThat(apps.token(apps.app("jira"))).hasToString("https://gaterook.com/api/v1/oauth/atlassian/token");
    assertThat(apps.token(apps.app("github"))).hasToString("https://gaterook.com/api/v1/oauth/github/token");
    assertThat(apps.serviceHost()).isEqualTo("gaterook.com");
  }

  @Test
  void theApisChangeOnlyForAFakeOnThisComputerOfACoreThatMayReachLoopback() {
    OAuthApps release = new OAuthApps(OAuthApps.SIGN_IN_SERVICE, "http://127.0.0.1:9", "http://127.0.0.1:9", 47465,
        false);
    assertThat(release.app("jira").api()).isEqualTo("https://api.atlassian.com");
    assertThat(release.app("github").api()).isEqualTo("https://api.github.com");
    assertThat(release.sites()).hasToString("https://api.atlassian.com/oauth/token/accessible-resources");

    OAuthApps dev = new OAuthApps(OAuthApps.SIGN_IN_SERVICE, "http://127.0.0.1:9", "http://localhost:8", 47465, true);
    assertThat(dev.app("jira").api()).isEqualTo("http://127.0.0.1:9");
    assertThat(dev.app("github").api()).isEqualTo("http://localhost:8");
    assertThatThrownBy(() -> new OAuthApps(OAuthApps.SIGN_IN_SERVICE, "https://api.example.test", "", 47465, true))
        .isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void aJiraSiteIsReachedOnlyByAWellFormedCloudId() {
    OAuthApps apps = new OAuthApps(OAuthApps.SIGN_IN_SERVICE, "", "", 47465, false);

    assertThat(apps.jiraApi("1324a887-45db-1bf4-1e99-ef0ff456d421"))
        .isEqualTo("https://api.atlassian.com/ex/jira/1324a887-45db-1bf4-1e99-ef0ff456d421");
    for (String bad : new String[] {null, "", "../admin", "a/b", "x".repeat(65), "id?x=1"}) {
      assertThatThrownBy(() -> apps.jiraApi(bad)).as(String.valueOf(bad)).isInstanceOf(TrackerException.class);
    }
  }

  @Test
  void theFormsOfferASignInForJiraCloudAndGitHubDotComAndSayWhatTheyGrant() {
    OAuthApps apps = new OAuthApps(OAuthApps.SIGN_IN_SERVICE, "", "", 47465, false);

    assertThat(apps.signIn("jira").available()).isTrue();
    assertThat(apps.signIn("jira").deployment()).isEqualTo("cloud");
    assertThat(apps.signIn("jira").hint()).contains("Jira Cloud only").contains("gaterook.com")
        .contains("keeps nothing").contains("personal access token");
    assertThat(apps.signIn("github").available()).isTrue();
    assertThat(apps.signIn("github").hint()).contains("all your private repositories")
        .contains("never gives it to git or to an agent").contains("Enterprise Server").contains("keeps nothing");
    assertThat(apps.signIn("linear")).isNull();
    assertThat(apps.app(null)).isNull();
    assertThat(apps.app("jira").pkce()).isFalse();
    assertThat(apps.app("github").pkce()).isTrue();
    assertThatThrownBy(() -> new OAuthApps(OAuthApps.SIGN_IN_SERVICE, "", "", 0, false))
        .isInstanceOf(IllegalArgumentException.class);
  }
}
