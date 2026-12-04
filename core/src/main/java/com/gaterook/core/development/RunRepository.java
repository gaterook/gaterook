package com.gaterook.core.development;

/** One repository of a run, fixed at start and covered by the run row MAC. */
public record RunRepository(String id, String folder, String worktree, String branch, String baseBranch,
    String baseSha) {}
