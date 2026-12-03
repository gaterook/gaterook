package com.gaterook.core.development;

/**
 * What a tracker can do, so the pages offer only that: sprint, components and fix versions of a new issue, workflow
 * transitions at hand-off, pasted screenshots (attachments and inline images), priority, assignee, labels, milestone,
 * projects (against repositories) as the places issues live in, and a pull request that closes the issue by itself.
 */
public record Capabilities(boolean sprints, boolean components, boolean fixVersions, boolean transitions,
    boolean attachments, boolean inlineImages, boolean priority, boolean assignee, boolean labels, boolean milestone,
    boolean projectsAsScopes, boolean pullRequests) {}
