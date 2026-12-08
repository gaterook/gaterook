package com.gaterook.core.development;

import java.time.Instant;

/** An agent-authored note and the task context in which it was recorded. */
public record AgentMemory(String id, String repositoryId, String project, String issueKey, String runId,
    String agent, Instant createdAt, String text) {}
