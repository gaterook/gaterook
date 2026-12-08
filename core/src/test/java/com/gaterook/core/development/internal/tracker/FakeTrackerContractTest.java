package com.gaterook.core.development.internal.tracker;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.TrackerHarness;
import com.gaterook.core.development.TrackerServer;
import java.util.List;
import org.junit.jupiter.api.Test;

/**
 * The contract against a tracker that exists only in test code: one class, no registration beyond being a bean, nothing
 * changed in the code that runs agents. It never touches the network.
 */
class FakeTrackerContractTest extends TrackerProviderContract {

  @Override
  protected IssueTracker tracker(TrackerHarness h) {
    return new FakeTracker(h.cursors);
  }

  @Override
  protected void script(TrackerServer s) {
    // No network.
  }

  @Override
  protected Link link(String connectionId, char[] token) {
    return TrackerHarness.link(connectionId, "https://fake.example", "local", null, token);
  }

  @Override
  protected List<String> firstPage() {
    return List.of("FAKE-1", "FAKE-2");
  }

  @Override
  protected List<String> secondPage() {
    return List.of("FAKE-3");
  }

  @Override
  protected String goodKey() {
    return "FAKE-1";
  }

  @Override
  protected String scope() {
    return "FAKE";
  }

  @Override
  protected String searchText() {
    return "anything";
  }

  @Override
  protected List<String> badKeys() {
    return List.of("", "fake-1", "FAKE-0", "FAKE-1/../x", "FAKE-1?y", "FAKE 1");
  }

  @Test
  void aThirdTrackerJoinsTheRegistryBesideTheOthers() {
    TrackerRegistry registry = new TrackerRegistry(List.of(
        new com.gaterook.core.development.internal.tracker.jira.JiraTracker(harness.http, harness.cursors, JSON),
        new com.gaterook.core.development.internal.tracker.github.GitHubTracker(harness.http, harness.cursors,
            JSON, org.mockito.Mockito.mock(com.gaterook.core.development.internal.tracker.github.GitHubIssueWorkflow.class)),
        tracker));

    assertThat(registry.all()).extracting(IssueTracker::kind).containsExactly("jira", "github", "fake");
    assertThat(registry.get("fake")).isSameAs(tracker);
  }
}
