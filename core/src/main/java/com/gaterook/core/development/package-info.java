/**
 * Development module (ARCHITECTURE.md §2.2): issue trackers and their connections (Jira, GitHub Issues), the coding
 * agents found on this computer with their accounts and installers, and agent runs on an issue: a git worktree per
 * run, the agent's own program over its protocol (ACP, the Codex app-server, Claude Code's stream-json), answers to
 * its permission requests by the run's mode, endpoint tokens per run and the hand-off. Agents sign in with their own
 * programs: no token of theirs reaches this module.
 *
 * <p>Allowed dependencies are those of the architecture's module table; the public API is this package, every
 * subpackage is internal.
 */
@ApplicationModule(displayName = "Development", allowedDependencies = {"platform", "settings", "secrets", "endpoints",
    "approvals"})
package com.gaterook.core.development;

import org.springframework.modulith.ApplicationModule;
