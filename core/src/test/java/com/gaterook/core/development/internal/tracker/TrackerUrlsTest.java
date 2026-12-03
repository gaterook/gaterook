package com.gaterook.core.development.internal.tracker;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import org.junit.jupiter.api.Test;

class TrackerUrlsTest {

  @Test
  void anAddressIsLowerCasedAndLosesItsTrailingSlash() {
    assertThat(TrackerUrls.normalize("  https://Acme.Atlassian.NET/  ", false)).isEqualTo("https://acme.atlassian.net");
    assertThat(TrackerUrls.normalize("https://x.test:8443/jira//", false)).isEqualTo("https://x.test:8443/jira");
  }

  @Test
  void onlyPlainHttpsAddressesPass() {
    for (String bad : new String[] {null, "", " ", "acme.atlassian.net", "http://x.test", "ftp://x.test", "file:///etc/passwd",
        "https://u:p@x.test", "https://x.test?a=b", "https://x.test#f", "https://x.test/a/../b", "https://x.test/a/./b",
        "https://x.test/a%2fb", "https://x.test/a b", "https://x.test\\evil", "https://xn--é.test", "https://x.test:0",
        "https://x.test:99999", "https://", "https://x.test/" + "a".repeat(600), "https://x.test/\nx"}) {
      assertThatThrownBy(() -> TrackerUrls.normalize(bad, false)).as(String.valueOf(bad))
          .isInstanceOf(TrackerException.class);
    }
  }

  @Test
  void httpIsOnlyForLoopbackAndOnlyWhenTheDevelopmentFlagIsOn() {
    assertThat(TrackerUrls.normalize("http://127.0.0.1:9000", true)).isEqualTo("http://127.0.0.1:9000");
    assertThat(TrackerUrls.normalize("http://localhost:9000/x", true)).isEqualTo("http://localhost:9000/x");
    assertThatThrownBy(() -> TrackerUrls.normalize("http://127.0.0.1:9000", false)).isInstanceOf(TrackerException.class);
    assertThatThrownBy(() -> TrackerUrls.normalize("http://example.test", true)).isInstanceOf(TrackerException.class);
  }

  @Test
  void theOriginIsWhatABrowserComputesForTheAddress() {
    assertThat(TrackerUrls.origin("https://acme.atlassian.net")).isEqualTo("https://acme.atlassian.net");
    assertThat(TrackerUrls.origin("https://jira.acme.internal:8443/jira")).isEqualTo("https://jira.acme.internal:8443");
    assertThat(TrackerUrls.origin("https://Acme.Atlassian.NET:443/")).isEqualTo("https://acme.atlassian.net");
    assertThat(TrackerUrls.origin("HTTPS://ghe.example.com/api/v3")).isEqualTo("https://ghe.example.com");
    assertThat(TrackerUrls.origin("https://10.0.0.5:8443")).isEqualTo("https://10.0.0.5:8443");
  }

  @Test
  void anAddressABrowserWouldReadDifferentlyHasNoOrigin() {
    for (String bad : new String[] {"http://jira.acme.internal", "http://127.0.0.1:9000", "ftp://x.test", "https://",
        "https://[::1]:8443", "https://010.0.0.1", "not an address"}) {
      assertThatThrownBy(() -> TrackerUrls.origin(bad)).as(bad).isInstanceOf(TrackerException.class);
    }
  }
}
