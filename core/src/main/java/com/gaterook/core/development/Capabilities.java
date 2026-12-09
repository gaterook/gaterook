package com.gaterook.core.development;

/**
 * What a tracker can do, so the pages offer only that: sprint, components and fix versions of a new issue, workflow
 * transitions at hand-off, pasted screenshots (attachments and inline images), priority, assignee, labels, milestone,
 * projects (against repositories) as the places issues live in, a pull request that closes the issue by itself, and
 * changing an issue's fields where it is read.
 */
public record Capabilities(boolean sprints, boolean components, boolean fixVersions, boolean transitions,
    boolean attachments, boolean inlineImages, boolean priority, boolean assignee, boolean labels, boolean milestone,
    boolean projectsAsScopes, boolean pullRequests, boolean editing) {

  /** Without changing fields where an issue is read. */
  public Capabilities(boolean sprints, boolean components, boolean fixVersions, boolean transitions,
      boolean attachments, boolean inlineImages, boolean priority, boolean assignee, boolean labels, boolean milestone,
      boolean projectsAsScopes, boolean pullRequests) {
    this(sprints, components, fixVersions, transitions, attachments, inlineImages, priority, assignee, labels,
        milestone, projectsAsScopes, pullRequests, false);
  }
}
