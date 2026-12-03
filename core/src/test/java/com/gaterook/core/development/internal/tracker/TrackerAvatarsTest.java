package com.gaterook.core.development.internal.tracker;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.TrackerHarness;
import com.gaterook.core.development.TrackerServer;
import java.util.List;
import java.util.Set;
import mockwebserver3.MockResponse;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

class TrackerAvatarsTest {

  private static Link link(String base) {
    return TrackerHarness.link("tk_avatars000001", base, "cloud", null, "private-token-123".toCharArray());
  }

  private static JsonNode picture(String url) {
    return TrackerHarness.JSON.createObjectNode().put("48x48", url);
  }

  @Test
  void acceptsProviderAvatarServicesAndRejectsOtherOriginsPathsCredentialsAndSchemes() {
    try (var h = new TrackerHarness()) {
      var avatars = h.http.avatars();
      var jira = link("https://example.atlassian.net");
      var github = link("https://api.github.com");
      var cdn = "https://avatar-management--avatars.us-west-2.prod.public.atl-paas.net";
      assertThat(avatars.github(github, "https://avatars.githubusercontent.com/u/20?v=4")).startsWith("/api/");
      assertThat(avatars.jira(jira, picture(cdn + "/a:1/abcd/48"))).startsWith("/api/");
      for (String url : List.of("https://evil.test/avatar", "http://avatars.githubusercontent.com/u/20",
          "https://user@avatars.githubusercontent.com/u/20", "https://avatars.githubusercontent.com:8443/u/20",
          "https://avatars.githubusercontent.com.evil.test/u/20", "https://avatars.githubusercontent.com/u/../u/20",
          "https://avatars.githubusercontent.com/u/%2f20", "http://127.0.0.1/admin", "data:image/svg+xml,hi")) {
        assertThat(avatars.github(github, url)).as(url).isNull();
      }
      for (String url : List.of(cdn + ".evil.test/avatar", cdn.replace("https:", "http:") + "/avatar",
          "https://example.atlassian.net/admin/delete", "https://example.atlassian.net/secure/useravatar?token=x",
          "https://example.atlassian.net/secure/useravatar#fragment", "https://thirdparty.test/secure/useravatar",
          "https://secure.gravatar.com/avatar/123")) {
        assertThat(avatars.jira(jira, picture(url))).as(url).isNull();
      }
      assertThat(avatars.jira(link("https://onprem.test"), picture(cdn + "/id/hash/48"))).isNull();
    }
  }

  @Test
  void neverFollowsRedirectsOrReturnsOversizedAndNonRasterResponses() {
    try (var source = new TrackerServer(); var foreign = new TrackerServer(); var h = new TrackerHarness()) {
      var avatars = h.http.avatars();
      var link = link(source.address());
      source.on("GET", "/avatars/u/1", r -> new MockResponse.Builder().code(302)
          .addHeader("Location", foreign.address() + "/metric").build());
      source.on("GET", "/avatars/u/2", r -> new MockResponse.Builder().addHeader("Content-Type", "image/png")
          .body("<svg/>").build());
      source.on("GET", "/avatars/u/3", r -> new MockResponse.Builder().addHeader("Content-Type", "image/gif")
          .body("GIF89a" + "x".repeat(65_536)).build());
      for (int i : List.of(1, 2, 3)) {
        String path = avatars.github(link, source.address() + "/avatars/u/" + i);
        String key = path.substring(path.lastIndexOf('/') + 1);
        assertThat(avatars.read(link, key)).isNull();
        assertThat(avatars.read(link, key)).isNull();
      }
      assertThat(source.requests()).hasSize(3);
      assertThat(foreign.requests()).isEmpty();
      try (var guarded = new TrackerHarness(Set.of(source.port()))) {
        var blocked = guarded.http.avatars();
        String path = blocked.github(link, source.address() + "/avatars/u/1");
        assertThat(blocked.read(link, path.substring(path.lastIndexOf('/') + 1))).isNull();
        assertThat(source.requests()).hasSize(3);
      }
    }
  }
}
