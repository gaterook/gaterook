package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.internal.session.RunItem.ToolKind;
import java.util.ArrayList;
import java.util.List;
import tools.jackson.databind.JsonNode;

/**
 * Claude Code's tools as the run sees them: what each one does, a short title, the shell command and the paths it
 * names. A search names the folder it starts from, so a pattern such as {@code /etc/**} or {@code ../**} counts as a
 * path outside the worktree.
 */
final class ClaudeTools {

  /** Tools that are not actions of their own: the to-do list, a question to the person, leaving plan mode. */
  static final String TODO = "TodoWrite";
  static final String QUESTION = "AskUserQuestion";
  static final String EXIT_PLAN = "ExitPlanMode";

  private ClaudeTools() {}

  static ToolKind kind(String name) {
    if (name == null) {
      return ToolKind.OTHER;
    }
    if (name.startsWith("mcp__")) {
      return ToolKind.MCP;
    }
    return switch (name) {
      case "Bash", "BashOutput", "KillShell", "KillBash" -> ToolKind.EXECUTE;
      case "Read", "NotebookRead" -> ToolKind.READ;
      case "Write", "Edit", "MultiEdit", "NotebookEdit", EXIT_PLAN -> ToolKind.EDIT;
      case "Glob", "Grep", "LS" -> ToolKind.SEARCH;
      case "WebFetch", "WebSearch" -> ToolKind.FETCH;
      case "Task", "Agent" -> ToolKind.AGENT;
      default -> ToolKind.OTHER;
    };
  }

  static String title(String name, JsonNode input) {
    String n = name == null ? "Tool" : name;
    return switch (n) {
      case "Bash" -> first(text(input, "description"), text(input, "command"), n);
      case "Read", "NotebookRead" -> "Read " + first(text(input, "file_path"), text(input, "notebook_path"), "a file");
      case "Write" -> "Write " + first(text(input, "file_path"), "a file");
      case "Edit", "MultiEdit" -> "Edit " + first(text(input, "file_path"), "a file");
      case "NotebookEdit" -> "Edit " + first(text(input, "notebook_path"), "a notebook");
      case "Glob" -> "Find " + first(text(input, "pattern"), "files");
      case "Grep" -> "Search for " + first(text(input, "pattern"), "text");
      case "LS" -> "List " + first(text(input, "path"), "a folder");
      case "WebFetch" -> "Fetch " + first(text(input, "url"), "a page");
      case "WebSearch" -> "Search the web for " + first(text(input, "query"), "something");
      case "Task", "Agent" -> first(text(input, "description"), text(input, "subagent_type"), "A task");
      default -> n.startsWith("mcp__") ? n.substring(5).replace("__", " › ") : n;
    };
  }

  /** The shell command of a Bash call, else {@code null}. */
  static String command(String name, JsonNode input) {
    return "Bash".equals(name) ? text(input, "command") : null;
  }

  /** The files and folders a call names, as written. */
  static List<String> paths(String name, JsonNode input) {
    List<String> paths = new ArrayList<>();
    if (name == null) {
      return paths;
    }
    switch (name) {
      case "Read", "Write", "Edit", "MultiEdit" -> add(paths, text(input, "file_path"));
      case "NotebookRead", "NotebookEdit" -> add(paths, text(input, "notebook_path"));
      case "LS" -> add(paths, text(input, "path"));
      case "Glob" -> {
        add(paths, text(input, "path"));
        add(paths, root(text(input, "pattern")));
      }
      case "Grep" -> {
        add(paths, text(input, "path"));
        add(paths, root(text(input, "glob")));
      }
      default -> {
        // Other tools name no paths.
      }
    }
    return paths;
  }

  /** A search or listing that names no folder: Claude runs it in its working folder, the worktree as a whole. */
  static boolean wholeWorktree(String name, JsonNode input) {
    return ("Grep".equals(name) || "Glob".equals(name) || "LS".equals(name)) && paths(name, input).isEmpty();
  }

  /** The to-do list of a {@code TodoWrite} call. */
  static List<RunItem.Plan.Step> steps(JsonNode input) {
    List<RunItem.Plan.Step> steps = new ArrayList<>();
    JsonNode todos = input == null ? null : input.get("todos");
    if (todos != null && todos.isArray()) {
      for (JsonNode t : todos) {
        String status = text(t, "status");
        steps.add(new RunItem.Plan.Step(first(text(t, "content"), ""), status == null ? "pending" : status));
      }
    }
    return steps;
  }

  /**
   * The folder a glob starts from: the part before the first wildcard, up to its last {@code /}; {@code null} when it
   * starts in the working folder.
   */
  static String root(String pattern) {
    if (pattern == null) {
      return null;
    }
    int wild = pattern.length();
    for (char c : new char[] {'*', '?', '[', '{'}) {
      int i = pattern.indexOf(c);
      if (i >= 0) {
        wild = Math.min(wild, i);
      }
    }
    String fixed = pattern.substring(0, wild);
    int slash = fixed.lastIndexOf('/');
    if (wild == pattern.length()) {
      return fixed.isEmpty() ? null : fixed;
    }
    return slash < 0 ? null : slash == 0 ? "/" : fixed.substring(0, slash);
  }

  static String text(JsonNode node, String field) {
    JsonNode v = node == null ? null : node.get(field);
    return v == null || !v.isString() ? null : v.asString();
  }

  private static void add(List<String> paths, String path) {
    if (path != null && !path.isBlank()) {
      paths.add(path);
    }
  }

  private static String first(String... values) {
    for (String v : values) {
      if (v != null && !v.isBlank()) {
        return v;
      }
    }
    return null;
  }
}
