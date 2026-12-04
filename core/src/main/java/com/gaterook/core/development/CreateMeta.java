package com.gaterook.core.development;

import java.util.List;

/**
 * What a new issue in one scope can say: its types with their fields, who can be assigned, and the sprints to put it
 * in (Jira only). Option ids are what {@link CreateRequest#fields} takes back.
 */
public record CreateMeta(String scope, List<IssueType> types, List<Option> assignees, List<Option> sprints) {

  /** @param kind {@code text}, {@code select}, {@code multi}, {@code user}, {@code number} or {@code date} */
  public record FieldMeta(String id, String name, boolean required, String kind, List<Option> options) {
    public FieldMeta {
      options = List.copyOf(options);
    }
  }

  /** Jira's hierarchy level is zero for a standard issue, positive for a parent type, and absent on older servers. */
  public record IssueType(String id, String name, List<FieldMeta> fields, Integer hierarchyLevel) {
    public IssueType {
      fields = List.copyOf(fields);
    }

    public IssueType(String id, String name, List<FieldMeta> fields) {
      this(id, name, fields, null);
    }
  }

  public record Option(String id, String name) {}

  public CreateMeta {
    types = List.copyOf(types);
    assignees = List.copyOf(assignees);
    sprints = List.copyOf(sprints);
  }
}
