package com.gaterook.core.development;

/** A run's signed repository, including the target of any conflict left by a host-initiated merge. */
public record RunRepository(String id, String folder, String worktree, String branch, String baseBranch,
    String baseSha, BranchTip mergingBase) {

  public RunRepository(String id, String folder, String worktree, String branch, String baseBranch, String baseSha) {
    this(id, folder, worktree, branch, baseBranch, baseSha, null);
  }

  RunRepository withBase(BranchTip base) {
    return new RunRepository(id, folder, worktree, branch, base.branch(), base.sha());
  }

  RunRepository withMergingBase(BranchTip target) {
    return new RunRepository(id, folder, worktree, branch, baseBranch, baseSha, target);
  }
}
