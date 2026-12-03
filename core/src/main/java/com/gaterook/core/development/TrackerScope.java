package com.gaterook.core.development;

/** A place issues live in: a Jira project ({@code PAY}) or a GitHub repository ({@code acme/api}). */
public record TrackerScope(String key, String name) {}
