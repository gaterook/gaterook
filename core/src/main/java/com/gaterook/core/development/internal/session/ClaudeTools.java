package com.gaterook.core.development.internal.session;

import com.gaterook.core.development.internal.session.RunItem.ToolKind;
import com.github.difflib.DiffUtils;
import com.github.difflib.UnifiedDiffUtils;
import java.util.ArrayList;
import java.util.List;
import java.util.stream.Stream;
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

  /** Characters of a requested file change kept for the person; a cut line keeps its prefix and ends in "…". */
  static final int MAX_CHANGE = 16_000;
  /** Lines of a change compared line by line; Myers' diff grows with their product. */
  private static final int MAX_DIFF_LINES = 2_000;

  private ClaudeTools() {}

  static ToolKind kind(String name) {
    if (name == null) {
      return ToolKind.OTHER;
    }
    if (name.startsWith("mcp__")) {
      return ToolKind.MCP;
    }
    return switch (name) {
      case "Bash", "PowerShell", "Monitor", "BashOutput", "KillShell", "KillBash" -> ToolKind.EXECUTE;
      case "Read", "NotebookRead" -> ToolKind.READ;
      case "Write", "Edit", "MultiEdit", "NotebookEdit" -> ToolKind.EDIT;
      case EXIT_PLAN -> ToolKind.SWITCH_MODE;
      case "Glob", "Grep", "LS" -> ToolKind.SEARCH;
      case "WebFetch", "WebSearch" -> ToolKind.FETCH;
      // A workflow runs its own agents in the background: the run sees it as one subagent.
      case "Task", "Agent", "Workflow", "RunWorkflow" -> ToolKind.AGENT;
      default -> ToolKind.OTHER;
    };
  }

  static String title(String name, JsonNode input) {
    String n = name == null ? "Tool" : name;
    return switch (n) {
      case "Bash", "PowerShell", "Monitor" -> first(text(input, "description"), text(input, "command"), n);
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
      case "Workflow", "RunWorkflow" -> first(text(input, "description"),
          text(input, "name") == null ? null : "Workflow " + text(input, "name"), "A workflow");
      default -> n.startsWith("mcp__") ? n.substring(5).replace("__", " › ") : n;
    };
  }

  /**
   * What a file change would write, as the hunks of a unified diff numbered from the change's own first line: an
   * edit's old and new text, a written file's whole content. At most {@link #MAX_CHANGE} characters and "…" where it
   * is cut; {@code null} for any other tool.
   */
  static String change(String name, JsonNode input) {
    StringBuilder out = new StringBuilder();
    switch (name == null ? "" : name) {
      case "Edit" -> diff(out, text(input, "old_string"), text(input, "new_string"));
      case "MultiEdit" -> {
        JsonNode edits = input == null ? null : input.get("edits");
        if (edits != null && edits.isArray()) {
          for (JsonNode e : edits) {
            if (!diff(out, text(e, "old_string"), text(e, "new_string"))) {
              break;
            }
          }
        }
      }
      case "Write" -> diff(out, null, text(input, "content"));
      case "NotebookEdit" -> diff(out, null, text(input, "new_source"));
      default -> {
        return null;
      }
    }
    return out.isEmpty() ? null : out.toString();
  }

  /**
   * Adds the hunks from {@code before} to {@code after} to {@code out}, without the files' header lines; false when
   * {@code out} reached {@link #MAX_CHANGE} and the hunks end in "…".
   */
  private static boolean diff(StringBuilder out, String before, String after) {
    String oldText = before == null ? "" : before;
    String newText = after == null ? "" : after;
    long oldLines = oldText.lines().count();
    long newLines = newText.lines().count();
    Stream<String> lines;
    if (oldLines + newLines > MAX_DIFF_LINES) {
      // Skip the costly comparison, but include every line that fits in the displayed change.
      String header = "@@ -1," + oldLines + " +1," + newLines + " @@";
      lines = Stream.concat(Stream.of(header), Stream.concat(oldText.lines().map(l -> "-" + l),
          newText.lines().map(l -> "+" + l)));
    } else {
      List<String> a = oldText.lines().toList();
      List<String> b = newText.lines().toList();
      List<String> unified = UnifiedDiffUtils.generateUnifiedDiff("a", "b", a, DiffUtils.diff(a, b), 3);
      lines = unified.stream().skip(2);
      if (unified.size() <= 2 && before != null && after != null && !before.equals(after)) {
        // The lines compare without their ends: a change of CRLF to LF, or of the last newline, shows no hunk.
        lines = Stream.of("@@ -1 +1 @@", " Only line endings change.");
      }
    }
    var remaining = lines.iterator();
    while (remaining.hasNext()) {
      String line = remaining.next();
      int room = MAX_CHANGE - out.length() - 1;
      if (line.length() > room) {
        out.append(out.isEmpty() ? "" : "\n").append(line, 0, Math.min(line.length(), Math.max(1, room)))
            .append('…');
        return false;
      }
      out.append(out.isEmpty() ? "" : "\n").append(line);
    }
    return true;
  }

  /** The shell command of a Bash call, else {@code null}. */
  static String command(String name, JsonNode input) {
    return "Bash".equals(name) || "PowerShell".equals(name) || "Monitor".equals(name) ? text(input, "command") : null;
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
