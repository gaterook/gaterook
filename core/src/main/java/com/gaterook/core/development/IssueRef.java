package com.gaterook.core.development;

/** One issue on one connection: the key is the tracker's ({@code PAY-311}, {@code acme/api#12}). */
public record IssueRef(String connectionId, String key) {}
