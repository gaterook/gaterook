package com.gaterook.core.development;

/** A local branch name and the exact commit observed for it. */
public record BranchTip(String branch, String sha) {}
