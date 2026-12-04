package com.gaterook.core.development;

/** A workflow action available on one issue, with its destination status as shown in the task list. */
public record IssueTransition(String id, String label, String status, String statusCategory) {}
